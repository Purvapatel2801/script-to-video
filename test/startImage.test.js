import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pipeline } from '../src/pipeline.js';

const MD = `# Ep64 — Thanksgiving Song

### Scene 8A — Turkey Dance: "Shake!" — 1:41.0–1:48.0 (generate 7s)

**Image Prompt**

\`\`\`
3D CGI style. Full 16:9 frame, medium wide shot. Tom the turkey on a stage.
\`\`\`

**Video Prompt**

\`\`\`
Subject: Tom
SHOT 1 (0–7 s): Tom shakes his feathers.
Camera: slow push-in.
No lip sync.
\`\`\`

### Scene 8B — Turkey Dance: "Wiggle your tail!" — 1:48.0–1:55.0 (generate 7s)

**Start image:** the last clean frame of Scene 8A (no new image needed).

**Video Prompt**

\`\`\`
Subject: Tom
SHOT 1 (0–7 s): Tom wiggles his tail.
Camera: static wide.
No lip sync.
\`\`\`
`;

function setup(settings = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-'));
  const md = path.join(root, 'ep64.md'); fs.writeFileSync(md, MD);
  const calls = [];
  let n = 0;
  const hub = { async call(server, tool, args) {
    calls.push({ tool, args });
    if (tool === 'generate_image') return { job_id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}` };
    if (tool === 'image_to_video') return { generationId: `g${++n}` };
    throw new Error(`unexpected ${tool}`);
  } };
  const pl = new Pipeline({ hub, getSettings: () => ({ autoQc: false, ...settings }), getApiKey: () => '' });
  pl.download = async (url, file) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, url); return file; };
  const gen = pl.gen.bind(pl);
  pl.gen = () => { const g = gen(); g.higgsWait = async (id) => `https://hf/${id}.png`;
    g.klingWait = async (gid) => { await new Promise((r) => setTimeout(r, 30)); return `https://kling/${gid}.mp4`; };
    g.klingUploadFile = async (f) => `https://kling.up/${path.basename(f)}`; return g; };
  const lastFrames = [];
  pl.sandbox = { uploadLocal: async (f) => ({ mediaId: 'm', url: `https://hf/${path.basename(f)}` }),
    lastFrame: async (u) => { lastFrames.push(u); return { url: 'https://hf/lastframe.png', mediaId: 'lf' }; } };
  pl.createProject(root, 'Ep64');
  pl.loadScript(md);
  pl.loadScenes();
  return { pl, calls, lastFrames };
}

const firstImage = (calls, i = -1) => calls.filter((c) => c.tool === 'image_to_video').at(i).args.inputs[0].url;

test('8B has no image of its own and follows 8A', async () => {
  const { pl } = setup();
  const b = pl.findScene('8b');
  assert.deepEqual({ from: b.startImage.from, mode: b.startImage.mode }, { from: '8A', mode: 'lastFrame' });
  pl.scanImagePrompts();
  assert.equal(b.lint.image[0].level, 'info');
  await assert.rejects(pl.generateImage(b.id), /no image of its own/);
  assert.throws(() => pl.approveImage(b.id), /follows Scene 8A/);
  await assert.rejects(pl.generateClip(b.id), /Approve Scene 8A's image first/);
  await pl.generateImage(pl.findScene('8A').id);
  pl.approveImage(pl.findScene('8A').id);
  assert.equal(pl.view().scenes.find((s) => s.number === '8B').imageReady, true);
  assert.equal(pl.stepStates().images, 'done');
  assert.equal(pl.stepStates().imageApproval, 'done');
});

test('default: 8B and 8C clips start from the same 8A image (one upload, same URL)', async () => {
  const { pl, calls, lastFrames } = setup();
  const md = fs.readFileSync(pl.p.script.file, 'utf8')
    + '\n### Scene 8C — Turkey Dance: "Stomp your feet!" — 1:55.0–2:02.0 (generate 7s)\n\n**Start image:** the last clean frame of Scene 8B.\n\n**Video Prompt**\n\n```\nSubject: Tom\nSHOT 1 (0–7 s): Tom stomps.\n```\n';
  fs.writeFileSync(pl.p.script.file, md);
  pl.loadScenes();
  const a = pl.findScene('8A'); const b = pl.findScene('8B'); const c = pl.findScene('8C');
  await pl.generateImage(a.id);
  pl.approveImage(a.id);
  await pl.generateClip(a.id);
  await Promise.all([pl.generateClip(b.id), pl.generateClip(c.id)]);
  const urls = calls.filter((x) => x.tool === 'image_to_video').map((x) => x.args.inputs[0].url);
  assert.equal(urls.length, 3);
  assert.equal(new Set(urls).size, 1, 'same 8A image for 8A, 8B and 8C');
  assert.equal(lastFrames.length, 0);
  assert.deepEqual([b.clip.startFrom, c.clip.startFrom], ["Scene 8A's image", "Scene 8A's image"]);
  const v = pl.view().scenes.find((s) => s.number === '8C');
  assert.deepEqual([v.rootNumber, v.startMode], ['8A', 'sourceImage']);
  assert.match(v.sourceImage, /08A_/);
});

test('lastFrame setting: 8B clip falls back to 8A image, then uses the last frame of 8A\'s clip', async () => {
  const { pl, calls, lastFrames } = setup({ continuationStart: 'lastFrame' });
  const a = pl.findScene('8A'); const b = pl.findScene('8B');
  await pl.generateImage(a.id);
  pl.approveImage(a.id);
  await pl.generateClip(b.id);
  assert.match(firstImage(calls), /08A_.*_v1\.png$/, 'falls back to 8A image');
  assert.equal(b.clip.startFrom, 'Scene 8A image');
  await pl.generateClip(a.id);
  await pl.generateClip(b.id);
  assert.equal(lastFrames.length, 1);
  assert.match(firstImage(calls), /lastframe\.png$/);
  assert.match(b.clip.startFrom, /last frame of Scene 8A's clip/);
});

test('lastFrame setting: generated together, 8B waits for 8A\'s clip and starts from its last frame', async () => {
  const { pl, calls, lastFrames } = setup({ continuationStart: 'lastFrame' });
  const a = pl.findScene('8A'); const b = pl.findScene('8B');
  await pl.generateImage(a.id);
  pl.approveImage(a.id);
  await Promise.all([pl.generateClip(a.id), pl.generateClip(b.id)]);
  const order = calls.filter((c) => c.tool === 'image_to_video').map((c) => c.args.inputs[0].url);
  assert.equal(order.length, 2);
  assert.match(order[0], /08A_.*\.png$/);
  assert.match(order[1], /lastframe\.png$/);
  assert.equal(lastFrames.length, 1);
});

test('Load Scenes re-reads the .md (script loaded before the update, or edited since)', async () => {
  const { pl } = setup();
  // Simulate a project saved by an older version: scenes without startImage.
  for (const s of [...pl.p.draftScenes, ...pl.p.scenes]) delete s.startImage;
  assert.equal(pl.findScene('8B').startImage, undefined);
  pl.loadScenes();
  assert.equal(pl.findScene('8B').startImage.from, '8A');
  pl.scanImagePrompts();
  assert.deepEqual(pl.findScene('8B').lint.image.map((l) => l.level), ['info']);
});

test('part scenes with an empty image prompt continue from the previous part (8B ← 8A, 8C ← 8B)', async () => {
  const { pl } = setup();
  const md = fs.readFileSync(pl.p.script.file, 'utf8')
    .replace('**Start image:** the last clean frame of Scene 8A (no new image needed).\n', '**Image Prompt**\n\n```\n```\n')
    + '\n### Scene 8C — Turkey Dance: "Stomp your feet!" — 1:55.0–2:02.0 (generate 7s)\n\n**Video Prompt**\n\n```\nSubject: Tom\nSHOT 1 (0–7 s): Tom stomps.\n```\n';
  fs.writeFileSync(pl.p.script.file, md);
  pl.loadScenes();
  assert.deepEqual([pl.findScene('8B').startImage.from, pl.findScene('8C').startImage.from], ['8A', '8B']);
  assert.ok(pl.findScene('8B').startImage.inferred);
  pl.scanImagePrompts();
  assert.ok(!pl.p.scenes.some((s) => s.lint.image.some((l) => l.level === 'error')));
  const v = pl.view().scenes.find((s) => s.number === '8C');
  assert.equal(v.sourceNumber, '8B');
});

test('auto-QC never re-rolls a clip on its own (credits): technical fail and Claude fail both stop at v1', async () => {
  const { pl, calls } = setup({ autoQc: true, autoClipQc: true, qcMode: 'technical', qcMaxRetries: 2 });
  pl.sandbox.uploadLocal = async () => ({ url: 'https://hf/clip.mp4' });
  pl.sandbox.clipQc = async () => ({ tech: { problems: ['frozen stretches (s): [2.1]'], notes: [], sheets: [], cuts: [] }, sheets: [] });
  const a = pl.findScene('8A');
  await pl.generateImage(a.id);
  pl.approveImage(a.id);
  await pl.generateClip(a.id);
  assert.equal(calls.filter((c) => c.tool === 'image_to_video').length, 1, 'technical fail → no v2');
  assert.equal(a.clip.qc.pass, false);
  pl.getSettings = () => ({ autoQc: true, autoClipQc: true, qcMode: 'claude', qcMaxRetries: 2 });
  pl.getApiKey = () => 'k';
  pl.qc = () => ({ checkClip: async () => ({ pass: false, score: 40, summary: 'drift', issues: [], fix_prompt: 'x' }) });
  await pl.generateClip(a.id);
  assert.equal(calls.filter((c) => c.tool === 'image_to_video').length, 2, 'Claude fail with auto-regenerate clips off → no extra clip');
});

test('clip QC is not automatic by default; 1276x720 for 16:9 is a warning, not a failure', async () => {
  const { pl } = setup({ autoQc: true, qcMode: 'technical' });
  let qcRuns = 0;
  pl.sandbox.uploadLocal = async () => ({ url: 'https://hf/clip.mp4' });
  pl.sandbox.clipQc = async () => { qcRuns++; return { tech: { problems: ['resolution 1276x720 vs 1280x720'], notes: [], sheets: [], cuts: [] }, sheets: [] }; };
  const a = pl.findScene('8A');
  await pl.generateImage(a.id);
  pl.approveImage(a.id);
  await pl.generateClip(a.id);
  assert.equal(qcRuns, 0, 'no automatic clip QC');
  await pl.clipQc(a.id);
  assert.equal(qcRuns, 1);
  assert.equal(a.clip.qc.pass, true);
  assert.deepEqual(a.clip.qc.tech.problems, []);
  assert.match(a.clip.qc.tech.notes[0], /1276x720/);
});

test('Auto-fix on a technically failed clip regenerates it (no re-check, current prompt)', async () => {
  const { pl, calls } = setup({ qcMode: 'technical' });
  let qcRuns = 0;
  pl.sandbox.uploadLocal = async () => ({ url: 'https://hf/clip.mp4' });
  pl.sandbox.clipQc = async () => { qcRuns++; return { tech: { problems: ['frozen stretches (s): [2.4]'], notes: [], sheets: [], cuts: [] }, sheets: [] }; };
  const a = pl.findScene('8A');
  await pl.generateImage(a.id);
  pl.approveImage(a.id);
  await pl.generateClip(a.id);
  await pl.clipQc(a.id);
  assert.equal(a.clip.qc.pass, false);
  await pl.clipQc(a.id, { fix: true });
  assert.equal(qcRuns, 1, 'used the failed result on screen');
  assert.equal(calls.filter((c) => c.tool === 'image_to_video').length, 2, 'v2 made on request');
  assert.equal(a.clip.attempt, 2);
});

test('re-QC does not upload the same clip to Higgsfield again (also after switching versions)', async () => {
  const { pl } = setup({ qcMode: 'technical' });
  let uploads = 0;
  pl.sandbox.uploadLocal = async (f) => { uploads++; return { url: `https://hf/${uploads}.mp4` }; };
  pl.sandbox.clipQc = async () => ({ tech: { problems: [], notes: [], sheets: [], cuts: [] }, sheets: [] });
  const a = pl.findScene('8A');
  await pl.generateImage(a.id);
  pl.approveImage(a.id);
  await pl.generateClip(a.id);
  await pl.clipQc(a.id);
  await pl.clipQc(a.id);
  assert.equal(uploads, 1);
  await pl.generateClip(a.id);
  await pl.clipQc(a.id);
  assert.equal(uploads, 2, 'v2 is a new file');
  pl.useClipAttempt(a.id, 1);
  await pl.clipQc(a.id);
  assert.equal(uploads, 2, 'v1 already in Higgsfield');
  assert.equal(a.clip.hfUrl, 'https://hf/1.mp4');
});

test('Step 15 option 2: metadata lists approved clips in song order with Kling generation IDs', async () => {
  const { pl } = setup();
  const a = pl.findScene('8A'); const b = pl.findScene('8B');
  await pl.generateImage(a.id);
  pl.approveImage(a.id);
  await pl.generateClip(a.id);
  await pl.generateClip(b.id);
  pl.approveClip(a.id); pl.approveClip(b.id);
  const m = pl.assemblyMetadata();
  assert.deepEqual(m.rows.map((r) => r.scene), ['8A', '8B']);
  assert.ok(m.rows.every((r) => /^g\d+$/.test(r.jobId)));
  assert.match(m.text, /\| 1 \| 8A \| .* \| 1:41 \| 1:48 \| 7 \| g\d+ \| v1 \|/);
  assert.match(m.ids, /^Scene 8A: g\d+\nScene 8B: g\d+$/);
  assert.ok(fs.existsSync(m.file));
  pl.useClipAttempt(a.id, 1);
  assert.ok(a.clip.jobId, 'ID kept when switching versions');
});

test('clip model setting: Kling 4.0 gets only its own options; Kling 3.0 unchanged', async () => {
  const { pl, calls } = setup({ clipModel: 'kling-video-v4_0', multiShot: true, clipResolution: '720p' });
  const a = pl.findScene('8A');
  await pl.generateImage(a.id);
  pl.approveImage(a.id);
  await pl.generateClip(a.id);
  let c = calls.filter((x) => x.tool === 'image_to_video').pop().args;
  assert.equal(c.model, 'kling-video-v4_0');
  assert.deepEqual(c.arguments.map((x) => x.name), ['prompt', 'duration', 'resolution']);
  assert.match(c.arguments[0].value, /Multi-shot: cut between the SHOT beats/, 'multi-shot setting carried in the prompt');
  assert.equal(c.inputs[0].name, 'first_image');
  assert.equal(a.clip.model, 'kling-video-v4_0');
  pl.getSettings = () => ({ autoQc: false, clipModel: 'kling-video-v3_0', multiShot: true, clipResolution: '720p' });
  await pl.generateClip(a.id);
  c = calls.filter((x) => x.tool === 'image_to_video').pop().args;
  assert.equal(c.model, 'kling-video-v3_0');
  assert.deepEqual(c.arguments.map((x) => x.name), ['prompt', 'duration', 'resolution', 'prefer_multi_shots', 'enable_audio']);
});

test('clip length limit follows the model (30 s on Kling 4.0, 15 s on 3.0)', async () => {
  const { setClipModel, clipMax } = await import('../src/clipModels.js');
  const { planSplit } = await import('../src/scriptEdit.js');
  setClipModel('kling-video-v4_0');
  assert.equal(clipMax(), 30);
  assert.equal(planSplit({ start: 0, end: 22, duration: 22 }).length, 1);
  setClipModel('kling-video-v3_0');
  assert.equal(planSplit({ start: 0, end: 22, duration: 22 }).length, 2);
});

test('clip model Higgsfield Seedance 2.5: generate_video with the scene image as start frame', async () => {
  const { pl, calls } = setup({ clipModel: 'seedance_2_5', clipResolution: '720p', clipAspect: '16:9' });
  const realCall = pl.hub.call.bind(pl.hub);
  let n = 0;
  pl.hub.call = async (server, tool, args) => (tool === 'generate_video' ? (calls.push({ tool, args }), { job_id: `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}` }) : realCall(server, tool, args));
  const a = pl.findScene('8A');
  await pl.generateImage(a.id);
  pl.approveImage(a.id);
  const gen = pl.gen.bind(pl);
  pl.gen = () => { const g = gen(); g.higgsWait = async (id, kind) => `https://hf/${id}.${kind === 'video' ? 'mp4' : 'png'}`; return g; };
  await pl.generateClip(a.id);
  const v = calls.find((c) => c.tool === 'generate_video').args.params;
  assert.equal(v.model, 'seedance_2_5');
  assert.equal(v.mode, 'omni_reference');
  assert.equal(v.duration, 7);
  assert.deepEqual(v.medias, [{ value: a.image.jobId, role: 'start_image' }], 'Higgsfield job of the approved image, no re-upload');
  assert.equal(v.generate_audio, false);
  assert.equal(a.clip.status, 'done');
  assert.equal(a.clip.provider, 'higgsfield');
  assert.ok(!calls.some((c) => c.tool === 'image_to_video'), 'Kling not used');
});
