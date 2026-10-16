// Polling, upload and response-parsing helpers for the Higgsfield and Kling MCP tools.
// Response shapes are parsed defensively (recursive search for ids, status, URLs)
// so small server-side schema changes don't break the app.

const DEFAULTS = { pollSeconds: 6, timeoutMinutes: 20 };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OK = /^(completed?|succeed(ed)?|success(ful)?|finished|done|ready)$/i;
const BAD = /^(failed?|error|nsfw|cancel(l)?ed|rejected|timeout|timed_out|blocked|moderated)$/i;

// ---------- generic JSON helpers ----------
export function walk(obj, fn, path = []) {
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      fn(k, v, path);
      walk(v, fn, [...path, k]);
    }
  }
}

export function findId(obj, keyPattern) {
  let found = null;
  walk(obj, (k, v) => {
    if (found == null && keyPattern.test(k) && (typeof v === 'string' || typeof v === 'number') && String(v)) found = String(v);
  });
  return found;
}

export function findStatus(obj) {
  const statuses = [];
  walk(obj, (k, v) => {
    if (/^(status|state|task_?status)$/i.test(k) && typeof v === 'string') statuses.push(v);
  });
  if (statuses.some((s) => BAD.test(s))) return 'failed';
  if (statuses.length && statuses.every((s) => OK.test(s))) return 'done';
  return statuses.length ? 'pending' : null;
}

export function findUrls(obj) {
  const urls = [];
  walk(obj, (k, v, path) => {
    if (typeof v === 'string' && /^https?:\/\//.test(v)) urls.push({ key: [...path, k].join('.'), url: v });
  });
  return urls;
}

export function pickMediaUrl(obj, kind) {
  const urls = findUrls(obj).filter(({ key }) => !/(cover|thumb|poster|preview|avatar|upload)/i.test(key));
  const ext = kind === 'video' ? /\.(mp4|mov|webm|m4v)(\?|$)/i : /\.(png|jpe?g|webp)(\?|$)/i;
  const noWm = urls.find(({ key, url }) => /without_?watermark/i.test(key) && (ext.test(url) || kind === 'video'));
  if (noWm) return noWm.url;
  return (urls.find(({ url }) => ext.test(url)) || urls.find(({ key }) => /(^|\.)(url|raw|result|output|min)/i.test(key)) || {}).url || null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- providers ----------
export class Generator {
  constructor(hub, settings, log = () => {}) {
    this.hub = hub;
    this.settings = { ...DEFAULTS, ...settings };
    this.log = log;
  }

  async klingUploadFile(file) {
    const fs = await import('node:fs');
    const ext = file.toLowerCase().split('.').pop();
    const contentType = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav' }[ext];
    if (!contentType) throw new Error(`Kling upload supports png/jpg/mp4/mp3/wav, not .${ext}`);
    return this.klingUploadBuffer(fs.readFileSync(file), contentType, file.split(/[\\/]/).pop());
  }

  async klingUploadBuffer(buf, contentType, filename) {
    filename ||= contentType === 'image/png' ? 'upload.png' : contentType === 'image/jpeg' ? 'upload.jpg' : 'upload.bin';
    const ticket = await this.hub.call('kling', 'file_upload', { contentType, filename, size: buf.length });
    const uploadUrl = findId(ticket, /upload_?url/i);
    const t = findId(ticket, /^ticket$/i);
    if (!uploadUrl || !t) throw new Error(`Kling upload ticket missing fields: ${JSON.stringify(ticket).slice(0, 300)}`);
    const form = new FormData();
    form.append('ticket', t);
    form.append('file', new Blob([buf], { type: contentType }), filename);
    const up = await fetch(uploadUrl, { method: 'POST', body: form });
    const body = await up.json().catch(() => ({}));
    const url = findUrls(body)[0]?.url;
    if (!up.ok || !url) throw new Error(`Kling upload failed (${up.status}): ${JSON.stringify(body).slice(0, 300)}`);
    return url;
  }

  async higgsWait(jobId, kind, onProgress) {
    const deadline = Date.now() + this.settings.timeoutMinutes * 60_000;
    while (Date.now() < deadline) {
      const res = await this.hub.call('higgsfield', 'jobs_wait', { jobs: [{ index: 0, job_id: jobId }], timeout_seconds: 15 });
      const status = findStatus(res);
      const url = pickMediaUrl(res, kind);
      if (status === 'failed') throw new Error(`Higgsfield job failed: ${JSON.stringify(res).slice(0, 400)}`);
      if ((status === 'done' || res?.all_terminal === true) && url) return url;
      if (res?.all_terminal === true && !url) throw new Error(`Higgsfield job ended without a result: ${JSON.stringify(res).slice(0, 400)}`);
      onProgress({ status: 'running', provider: 'higgsfield', jobId, detail: status || 'queued' });
      await sleep((res?.poll_after_seconds ?? 2) * 1000);
    }
    throw new Error(`Timed out waiting for Higgsfield job ${jobId} — it may still finish; check your Higgsfield history.`);
  }

  async klingWait(generationId, kind, onProgress) {
    const deadline = Date.now() + this.settings.timeoutMinutes * 60_000;
    while (Date.now() < deadline) {
      await sleep(this.settings.pollSeconds * 1000);
      const res = await this.hub.call('kling', 'query_tasks', { generationId });
      const status = findStatus(res);
      const url = pickMediaUrl(res, kind);
      if (status === 'failed') throw new Error(`Kling task failed: ${JSON.stringify(res).slice(0, 400)}`);
      if (url && status !== 'pending') return url;
      onProgress({ status: 'running', provider: 'kling', jobId: generationId, detail: status || 'queued' });
    }
    throw new Error(`Timed out waiting for Kling task ${generationId} — it may still finish; check kling.ai.`);
  }
}

export function findHiggsJobId(res) {
  const direct = findId(res, /^job_?id$/i);
  if (direct) return direct;
  let id = null;
  walk(res, (k, v, path) => {
    if (!id && /^id$/i.test(k) && typeof v === 'string' && UUID.test(v) && !path.some((p) => /folder|project|workspace|media/i.test(p))) id = v;
  });
  return id;
}
