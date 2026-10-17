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
