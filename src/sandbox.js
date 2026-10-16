// Runs media jobs in the Higgsfield cloud sandbox (ffmpeg, faster-whisper) through the
// Higgsfield MCP `sandbox_exec` tool, and moves files in/out via Higgsfield media storage.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findId } from './providers.js';

const SCRIPTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sandbox-scripts');
const ROOT = '/home/user/stv';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

const MIME = {
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
};
const TYPE = (mime) => mime.split('/')[0] === 'audio' ? 'audio' : mime.split('/')[0] === 'video' ? 'video' : 'image';

export class Sandbox {
  constructor(hub, log = () => {}) {
    this.hub = hub;
    this.log = log;
  }

  async exec(command, { timeout = 110, imagePaths, background = false } = {}) {
    const args = background ? { command, background: true } : { command, timeout_seconds: timeout };
    if (imagePaths?.length) args.image_paths = imagePaths;
    const res = await this.hub.call('higgsfield', 'sandbox_exec', args);
    return { ...res, images: res.images || [] };
  }

  // Starts a script detached in its own job folder and waits for it to finish.
  async runJob(name, script, args, { timeoutMin = 25, onProgress = () => {} } = {}) {
    const id = `${name}-${Date.now()}`;
    const dir = `${ROOT}/jobs/${id}`;
    const b64 = fs.readFileSync(path.join(SCRIPTS_DIR, script)).toString('base64');
    const argStr = args.map(shq).join(' ');
    // Write the script, then start it with the tool's own background mode — sandbox_exec waits for
    // shell-backgrounded (&) children, so a plain `&` job hits the foreground timeout.
    await this.exec(`mkdir -p ${dir} && cd ${dir} && echo ${b64} | base64 -d > ${script} && echo ok`, { timeout: 30 });
    await this.exec(`cd ${dir} && python3 ${script} ${argStr} > out.log 2>&1; echo $? > exit_code`, { background: true });
    const deadline = Date.now() + timeoutMin * 60_000;
    while (Date.now() < deadline) {
      await sleep(5000);
      const r = await this.exec(`cd ${dir} 2>/dev/null || { echo MISSING; exit 0; }; cat exit_code 2>/dev/null; echo '---'; tail -c 1500 out.log`, { timeout: 20 });
      if (r.sandbox_created || /^MISSING/.test(r.stdout || '')) throw new Error('The Higgsfield sandbox was restarted while the job ran — please retry.');
      const [codePart, logPart = ''] = (r.stdout || '').split('---\n');
      const lastStep = (logPart.match(/STEP ([^\n]+)/g) || []).pop();
      onProgress(lastStep ? lastStep.replace('STEP ', '') : 'running');
      if (codePart.trim() !== '') {
        const code = parseInt(codePart.trim(), 10);
        if (code !== 0) throw new Error(`Sandbox job ${name} failed:\n${logPart.slice(-1200)}`);
        return { dir, log: logPart };
      }
    }
    throw new Error(`Sandbox job ${name} timed out`);
  }

  async readJson(file) {
    const r = await this.exec(`cat ${shq(file)}`, { timeout: 20 });
    return JSON.parse(r.stdout);
  }

  // Returns sandbox files as base64 images (max 4, ≤512 KiB total — the sheets are sized for this).
  async readImages(files) {
    const rel = files.slice(0, 4).map((f) => f.replace(/^\/home\/user\//, ''));
    const r = await this.exec('true', { timeout: 20, imagePaths: rel });
    return r.images;
  }

  // Uploads a local file to Higgsfield storage → {mediaId, url}. The sandbox can curl the url.
  async uploadLocal(file) {
    const ext = path.extname(file).toLowerCase();
    const mime = MIME[ext];
    if (!mime) throw new Error(`Unsupported file type ${ext}`);
    const res = await this.hub.call('higgsfield', 'media_upload', { filename: path.basename(file), content_type: mime });
    const up = res.uploads?.[0] || res;
    const uploadUrl = up.upload_url || findId(res, /upload_?url/i);
    const mediaId = up.media_id || findId(res, /media_?id/i);
    if (!uploadUrl || !mediaId) throw new Error(`Higgsfield upload ticket missing fields: ${JSON.stringify(res).slice(0, 300)}`);
    const body = fs.readFileSync(file);
    let put = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': up.content_type || mime }, body });
    if (put.status === 403) put = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': up.content_type || mime, 'If-None-Match': '*' }, body });
    if (!put.ok) throw new Error(`Upload to Higgsfield failed (${put.status}): ${(await put.text()).slice(0, 300)}`);
    await this.hub.call('higgsfield', 'media_confirm', { media_id: mediaId, type: TYPE(mime) });
    return { mediaId, url: up.url };
  }

  // A presigned slot the sandbox PUTs the finished file into (Higgsfield's guidance: create it before the job).
  async createUploadSlot(filename, mime = 'video/mp4') {
    const res = await this.hub.call('higgsfield', 'media_upload', { filename, content_type: mime });
    const up = res.uploads?.[0] || res;
    return { upload_url: up.upload_url, media_id: up.media_id, url: up.url, content_type: up.content_type || mime };
  }

  async confirm(mediaId, type) {
    return this.hub.call('higgsfield', 'media_confirm', { media_id: mediaId, type });
  }

  // Last clean frame of a clip (a little before the end, to skip encoder tail frames) → Higgsfield URL.
  async lastFrame(clipUrl) {
    const slot = await this.createUploadSlot(`lastframe-${Date.now()}.png`, 'image/png');
    const dir = `${ROOT}/lastframe-${Date.now()}`;
    const put = (extra) => `curl -sS -f -X PUT -H 'Content-Type: image/png' ${extra} --upload-file lf.png ${shq(slot.upload_url)}`;
    const r = await this.exec(
      `mkdir -p ${dir} && cd ${dir} && curl -sSfL ${shq(clipUrl)} -o in.mp4 && ` +
      `ffmpeg -y -loglevel error -sseof -0.15 -i in.mp4 -frames:v 1 -update 1 lf.png && ` +
      `{ ${put('')} || ${put(`-H 'If-None-Match: *'`)}; } && echo UPLOADED`,
      { timeout: 100 },
    );
    if (!/UPLOADED/.test(r.stdout || '')) throw new Error(`Could not extract the last frame: ${(r.stderr || r.stdout || '').slice(-300)}`);
    await this.confirm(slot.media_id, 'image');
    return { url: slot.url, mediaId: slot.media_id };
  }

  // ---- high-level jobs ----
  async transcribe(songUrl, model = 'small', onProgress) {
    const { dir } = await this.runJob('transcribe', 'transcribe.py', [songUrl, 'transcript.json', model], { onProgress, timeoutMin: 20 });
    return this.readJson(`${dir}/transcript.json`);
  }

  async clipQc(clipUrl, expectedDuration, width, height, onProgress) {
    const { dir } = await this.runJob('clipqc', 'clipqc.py', [clipUrl, 'qc', String(expectedDuration), String(width), String(height)], { onProgress, timeoutMin: 10 });
    const tech = await this.readJson(`${dir}/qc/qc.json`);
    const sheets = await this.readImages(tech.sheets.map((s) => `${dir}/${s}`));
    return { tech, sheets };
  }

  async assemble(manifest, onProgress) {
    const dir = `${ROOT}/manifests`;
    const name = `m-${Date.now()}.json`;
    const b64 = Buffer.from(JSON.stringify(manifest)).toString('base64');
    await this.exec(`mkdir -p ${dir} && echo ${b64} | base64 -d > ${dir}/${name} && echo ok`, { timeout: 30 });
    const job = await this.runJob('assemble', 'assemble.py', [`${dir}/${name}`], { onProgress, timeoutMin: 40 });
    const result = await this.readJson(`${job.dir}/asm/result.json`);
    const sheets = result.sheets?.length ? await this.readImages(result.sheets) : [];
    return { result, sheets };
  }
}
