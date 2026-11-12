import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ShortsStudio, wrap } from '../src/shorts/studio.js';
import { isoSeconds } from '../src/shorts/publish.js';

function setup(settings = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shorts-'));
  const cfg = {};
  const store = { get: (k) => cfg[k], set: (k, v) => { cfg[k] = v; } };
  const calls = [];
  const jpg = Buffer.from('jpeg').toString('base64');
  const sandbox = {
    uploadLocal: async (f) => { calls.push(['upload', path.basename(f)]); return { url: `https://hf/${path.basename(f)}`, mediaId: 'm1' }; },
    runJob: async (name, script, args) => { calls.push(['job', script, args]); return { dir: `/sb/${name}` }; },
    readJson: async (f) => (f.endsWith('analysis.json') ? {
      duration: 120, width: 1920, height: 1080,
      words: [['Johny,', 30.0, 30.4], ['Johny', 30.5, 30.9], ['yes', 31.0, 31.3], ['Papa!', 31.4, 32.0], ['Eating', 33.5, 33.9], ['sugar?', 34.0, 34.6]],
      segments: [], candidates: [{ start: 30, end: 60, score: 0.6, reasons: {}, text: 'Johny Johny', thumb: '/sb/c0.jpg' }, { start: 70, end: 100, score: 0.4, reasons: {}, text: '', thumb: '/sb/c1.jpg' }],
    } : { duration: 30, checks: [{ name: 'Vertical 1080x1920', pass: true }], uploaded: true, cover: '/sb/cover.jpg', strip: '/sb/strip.jpg' }),
    readImages: async (files) => files.map(() => ({ base64: jpg })),
    createUploadSlot: async (name) => ({ upload_url: 'https://up/put', media_id: 'mid', url: `https://cdn/${name}` }),
    confirm: async () => {},
    exec: async (cmd) => { calls.push(['exec', cmd.slice(0, 40)]); return { stdout: 'ok' }; },
  };
  const st = new ShortsStudio({ hub: { clients: {} }, sandbox, store, getSettings: () => settings, getApiKey: () => '', getRoot: () => root });
  return { st, root, calls, cfg };
}

test('shorts: source → best moments → pick → render → details → publish (separate from episodes)', async () => {
  const { st, root, calls } = setup();
  st.create('Johny Short');
  assert.ok(fs.existsSync(path.join(root, 'Johny_Short', 'short.json')));
  const mp4 = path.join(root, 'Ep_Full.mp4'); fs.writeFileSync(mp4, 'mp4');
  await st.setSourceFile(mp4, { title: 'Johny Johny Yes Papa | Who Ate the Sugar?' });
  assert.equal(st.s.source.url, 'https://hf/Ep_Full.mp4');
  await st.analyze();
  assert.equal(st.s.analysis.candidates.length, 2);
  assert.ok(fs.existsSync(st.s.analysis.candidates[0].thumbFile));
  assert.deepEqual([st.s.pick.start, st.s.pick.end], [30, 60]);
  assert.equal(st.s.style.hookText, 'Johny Johny Yes Papa');
  assert.deepEqual(st.s.style.captionLines.map((c) => c.text), ['Johny, Johny yes Papa!', 'Eating sugar?']);
  assert.equal(st.s.style.captionLines[0].start, 0);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) });
  try { await st.render(); } finally { globalThis.fetch = realFetch; }
  assert.equal(st.s.render.status, 'done');
  assert.ok(fs.existsSync(st.s.render.file));
  const job = calls.find((c) => c[0] === 'job' && c[1] === 'shorts_render.py');
  assert.ok(job, 'rendered in the sandbox');
  assert.match(st.s.meta.title, /#Shorts$/);
  assert.equal(st.s.meta.by, 'template');
  assert.match(st.s.meta.description, /#kidssongs/);
  st.youtube.upload = async (file, m) => ({ id: 'yt1', url: 'https://www.youtube.com/shorts/yt1', m });
  await st.publish('youtube');
  assert.equal(st.s.publish.youtube.url, 'https://www.youtube.com/shorts/yt1');
  await assert.rejects(st.publish('youtube'), /Already published/);
  assert.equal(st.list().length, 1);
});

test('shorts helpers', () => {
  assert.equal(wrap('Who ate the sugar today friends', 16), 'Who ate the\nsugar today\nfriends');
  assert.equal(isoSeconds('PT2M18S'), 138);
  assert.equal(isoSeconds('PT45S'), 45);
});

test('Meta publishing calls Instagram and Facebook Reels endpoints', async () => {
  const { st } = setup();
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    seen.push(String(url).replace(/access_token=[^&]+/, 'access_token=T'));
    const u = String(url);
    const body = u.includes('/me/accounts') ? { data: [{ id: 'P1', name: 'Little Hop Kids', access_token: 'PT', instagram_business_account: { id: 'IG1', username: 'littlehopkids' } }] }
      : u.endsWith('/IG1/media') ? { id: 'C1' } : u.includes('/C1?') ? { status_code: 'FINISHED' } : u.endsWith('/media_publish') ? { id: 'M1' }
      : u.includes('/M1?') ? { permalink: 'https://instagram.com/reel/x' } : u.includes('video_reels') && opts.body?.get?.('upload_phase') === 'start' ? { video_id: 'V1', upload_url: 'x' }
      : u.includes('rupload') ? { success: true } : { success: true };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    const c = await st.meta.connect('USER');
    assert.deepEqual([c.pageId, c.igId], ['P1', 'IG1']);
    const ig = await st.meta.publishInstagram('https://cdn/short.mp4', 'caption #shorts');
    assert.equal(ig.url, 'https://instagram.com/reel/x');
    const fb = await st.meta.publishFacebook('https://cdn/short.mp4', 'desc');
    assert.equal(fb.url, 'https://www.facebook.com/reel/V1');
    assert.ok(seen.some((u) => u.includes('rupload.facebook.com/video-upload/v21.0/V1')));
  } finally { globalThis.fetch = realFetch; }
});

test('shorts from a .md script: load → characters → 9:16 images → Seedance clips → assemble without a song', async () => {
  const { st, root, calls } = setup({ scriptClipModel: 'seedance_2_5', scriptClipResolution: '1080p', scriptClipAudio: true });
  let n = 0;
  st.hub = { clients: {}, async call(server, tool, args) {
    calls.push(['hub', server, tool, args]);
    if (tool === 'manage_reference_elements') return { items: [{ id: 'hf-tara', name: 'Tara-Sheet', status: 'completed', created_at: 1, medias: [{ id: 'job-tara', url: 'https://cdn/hf_tara_min.webp', type: 'image_job' }] }], next_cursor: null };
    if (tool === 'generate_image' || tool === 'generate_video') return { job_id: `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}` };
    throw new Error(`unexpected ${tool}`);
  } };
  st.getMainSettings = () => ({ imageModel: 'gpt_image_2_5', imageVariant: 'sunburst', imageResolution: '2k', imageQuality: 'high', qcMode: 'technical' });
  st.createFromScript('Tara Short');
  const md = path.join(root, 'tara.md');
  fs.writeFileSync(md, '# Tara says hi\n\n| Character | New or reused? |\n|---|---|\n| Tara | Reused |\n\n### Scene 1 — Wave — 0:00.0–0:05.0 (generate 5s)\n\n**Image Prompt**\n\n```\nTara waves in the garden, vertical 9:16.\n```\n\n**Video Prompt**\n\n```\nSubject: Tara\nSHOT 1 (0–5 s): Tara waves.\nNo lip sync.\n```\n\n### Scene 2 — Jump — 0:05.0–0:10.0 (generate 5s)\n\n**Image Prompt**\n\n```\nTara jumps.\n```\n\n**Video Prompt**\n\n```\nSubject: Tara\nSHOT 1 (0–5 s): Tara jumps.\n```\n');
  const e = st.ep;
  e.download = async (url, file) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, url); return file; };
  const gen = e.gen.bind(e);
  e.gen = () => { const g = gen(); g.higgsWait = async (id, kind) => `https://hf/${id}.${kind === 'video' ? 'mp4' : 'png'}`; return g; };
  e.sandbox = { ...st.sandbox, uploadLocal: st.sandbox.uploadLocal, createUploadSlot: st.sandbox.createUploadSlot, confirm: async () => {},
    exec: async () => ({ stdout: 'ok' }), runJob: async (name, script, args) => { calls.push(['job', script]); return { dir: `/sb/${name}` }; },
    assemble: async (manifest) => { calls.push(['job', 'assemble.py', manifest]); return { result: { duration: 10, checks: [{ name: 'Duration matches song', pass: true, detail: '10s' }], uploaded: true, sheets: [], timeline: [] }, sheets: [] }; },
    readJson: async () => ({}), readImages: async () => [] };
  await st.loadScriptFile(md);
  assert.equal(st.s.kind, 'script');
  assert.equal(e.p.scenes.length, 2);
  const tara = e.p.characters.find((c) => c.name === 'Tara');
  assert.deepEqual([tara.hfElement.name, tara.approved], ['Tara-Sheet', true], 'character picked from Higgsfield Elements automatically');
  await st.epCall('generateImages', [e.p.scenes.map((x) => x.id)]);
  const gi = calls.filter((c) => c[2] === 'generate_image');
  assert.equal(gi.length, 2);
  assert.equal(gi[0][3].params.aspect_ratio, '9:16', 'vertical images');
  st.epCall('approveImages', [e.p.scenes.map((x) => x.id)]);
  await st.epCall('generateClips', [e.p.scenes.map((x) => x.id)]);
  const gv = calls.filter((c) => c[2] === 'generate_video');
  assert.equal(gv.length, 2);
  assert.deepEqual([gv[0][3].params.model, gv[0][3].params.aspect_ratio, gv[0][3].params.resolution, gv[0][3].params.generate_audio], ['seedance_2_5', '9:16', '1080p', true]);
  for (const x of e.p.scenes) e.approveClip(x.id, true);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) });
  try { await st.assembleScript(); } finally { globalThis.fetch = realFetch; }
  assert.equal(st.s.render.status, 'done');
  assert.ok(fs.existsSync(st.s.render.file));
  const man = calls.find((c) => c[0] === 'job' && c[1] === 'assemble.py')[2];
  assert.deepEqual([man.song_url, man.total_duration, man.width, man.height], [null, 10, 1080, 1920], 'no song, 10 s plan, vertical');
  assert.match(st.s.meta.title, /#Shorts$/);
  assert.equal(st.list()[0].kind, 'script');
});
