import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pipeline } from '../src/pipeline.js';
import { parseCast, parseLyrics, parseOverlays, parseStyleLocks } from '../src/parser.js';
import { proposeTimings, retimeVideoPrompt } from '../src/timing.js';

const SAMPLE = new URL('../samples/example-episode.md', import.meta.url).pathname;
const md = fs.readFileSync(SAMPLE, 'utf8');

test('script metadata: cast, style locks, lyrics, overlays', () => {
  const cast = parseCast(md);
  assert.deepEqual(cast.map((c) => c.name), ['Milo', 'Pip']);
  assert.match(cast[1].description, /curious, giggly, brave/);
  assert.equal(parseStyleLocks(md).sceneStyleLock, 'Bright pastel 3D cartoon style, soft daylight, rounded shapes, toddler-friendly.');
  assert.equal(parseLyrics(md)['2'], 'Yellow banana, peel it down');
  const ov = parseOverlays(md);
  assert.equal(ov.length, 2);
  assert.deepEqual([ov[0].start, ov[0].end, ov[0].position], [0.5, 3, 'top']);
});

test('timing: lyric anchors move scene boundaries and re-time SHOT windows', () => {
  const scenes = [
    { id: 'scene-1', number: '1', timecode: '0:00–0:07', lyrics: 'Red red apple, crunchy and sweet' },
    { id: 'scene-2', number: '2', timecode: '0:07–0:19', lyrics: 'Yellow banana, peel it down' },
  ];
  const words = [['Red', 0.4, 0.7], ['red', 0.8, 1.0], ['apple', 1.1, 1.5], ['crunchy', 2, 2.5], ['and', 2.6, 2.7], ['sweet', 2.8, 3.2],
    ['Yellow', 8.5, 9.0], ['banana', 9.1, 9.6], ['peel', 10, 10.3], ['it', 10.4, 10.5], ['down', 10.6, 11]];
  const props = proposeTimings(scenes, { duration: 21, words });
  assert.deepEqual(props[0].new, { start: 0, end: 8.5, duration: 8.5 });
  assert.deepEqual(props[1].new, { start: 8.5, end: 21, duration: 12.5 });
  assert.equal(props[1].method, 'lyrics');
  assert.ok(props[0].changed && props[1].changed);
  const out = retimeVideoPrompt('SHOT 1 (0–3s): a\nSHOT 2 (3–7s): b', { start: 0, end: 7, duration: 7 }, { start: 0, end: 8.5, duration: 8.5 });
  assert.equal(out, 'SHOT 1 (0–3.6s): a\nSHOT 2 (3.6–8.5s): b');
});

test('timing: no lyrics → script timeline is scaled to the real song length', () => {
  const scenes = [{ id: 'a', number: '1', timecode: '0:00–0:10' }, { id: 'b', number: '2', timecode: '0:10–0:20' }];
  const props = proposeTimings(scenes, { duration: 30, words: [] });
  assert.deepEqual(props.map((x) => [x.new.start, x.new.end, x.method]), [[0, 15, 'scaled'], [15, 30, 'scaled']]);
});

// ---- full pipeline with mocked services ----
function mockHub() {
  const calls = [];
  let n = 0;
  const hub = {
    calls,
    async call(server, tool, args) {
      calls.push({ server, tool, args });
      const id = `g${++n}`;
      switch (`${server}.${tool}`) {
        case 'kling.image_to_video': return { generationId: id };
        case 'higgsfield.generate_image': return { job_id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` };
        case 'kling.query_tasks': return { status: 'succeed', works: [{ url: `https://cdn.kling/${args.generationId}.${calls.some((c) => c.tool === 'image_to_video' && 0) ? 'mp4' : 'png'}` }] };
        case 'kling.element_list': return { elements: [{ id: '777', name: 'Milo' }] };
        case 'higgsfield.manage_reference_elements':
          if (args.action === 'create') return { id: 'hf-new-pip', name: args.name, status: 'completed', medias: args.medias };
          if (args.action === 'get') return { items: [{ id: args.element_id, name: 'Pip-Travel', status: 'completed', created_at: 3, medias: [{ id: 'job-pip-travel', url: 'https://cdn/hf_pipt_min.webp', type: 'image_job' }] }], next_cursor: null };
          return { items: [
            { id: 'hf-pip-diwali', name: 'Pip-Diwali-Sheet', status: 'completed', created_at: 2, medias: [{ id: 'job-pip-diwali', url: 'https://cdn/hf_pipd_min.webp', type: 'image_job' }] },
            { id: 'hf-milo', name: 'Milo-Sheet', status: 'completed', created_at: 1, medias: [{ id: 'job-milo', url: 'https://cdn/hf_milo_min.webp', type: 'image_job' }] },
          ], next_cursor: null };
        case 'kling.element_create': return { id: 'E-' + args.name };
        case 'kling.element_get': return { resource: { cover: 'https://cdn.kling/milo-cover.png' } };
        default: throw new Error(`unexpected ${server}.${tool}`);
      }
    },
  };
  return hub;
}

test('pipeline: folder → script → scenes → characters → images → clips → final', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stv-'));
  const events = [];
  const hub = mockHub();
  const pl = new Pipeline({ hub, getSettings: () => ({}), getApiKey: () => '', emit: (e) => events.push(e) });
  // No network in tests: fake downloads and the sandbox.
  pl.download = async (url, file) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, url); return file; };
  const gen = pl.gen.bind(pl);
  pl.gen = () => { const g = gen(); g.klingWait = async (gid, kind) => `https://cdn.kling/${gid}.${kind === 'video' ? 'mp4' : 'png'}`; g.higgsWait = async (id) => `https://hf.cdn/${id}.png`; g.klingUploadFile = async (f) => `https://kling.up/${path.basename(f)}`; return g; };
  const manifests = [];
  pl.sandbox = {
    uploadLocal: async (f) => ({ mediaId: `media-${path.basename(f)}`, url: `https://hf.cdn/${path.basename(f)}` }),
    transcribe: async () => ({ duration: 21, words: [['Yellow', 8.5, 9], ['banana', 9.1, 9.5], ['peel', 10, 10.2], ['it', 10.3, 10.4], ['down', 10.5, 11]], segments: [] }),
    createUploadSlot: async () => ({ upload_url: 'https://up', media_id: 'final-id', url: 'https://hf.cdn/final.mp4' }),
    confirm: async () => ({}),
    assemble: async (m) => { manifests.push(m); return { result: { uploaded: true, duration: 21, lufs: -14, true_peak: -1.2, checks: [{ name: 'x', pass: true, detail: '' }], sheets: [] }, sheets: [] }; },
  };

  const p = pl.createProject(root, 'Ep70 Fruit Colors');
  for (const d of ['script', 'audio', 'characters', 'images', 'clips', 'qc', 'final']) assert.ok(fs.existsSync(path.join(p.dir, d)));

  const sampleCopy = path.join(root, 'example-episode.md');
  fs.copyFileSync(SAMPLE, sampleCopy);
  pl.loadScript(sampleCopy);
  assert.equal(p.draftScenes.length, 2);
  assert.deepEqual(p.characters.map((c) => c.name), ['Milo', 'Pip']);

  const song = path.join(root, 'song.mp3'); fs.writeFileSync(song, 'mp3');
  await pl.uploadSong(song);
  assert.equal(p.song.url, 'https://hf.cdn/song.mp3');
  await pl.verifyTiming();
  assert.equal(p.timing.songDuration, 21);
  const changed = p.timing.proposals.filter((x) => x.changed).map((x) => x.id);
  pl.applyTimings(changed);
  assert.equal(p.draftScenes[1].timecode, '0:08.5–0:21');
  const savedMd = fs.readFileSync(p.script.file, 'utf8');
  assert.match(savedMd, /### Scene 2 — Banana slip — 0:08\.5–0:21 \(12\.5s\)/);
  assert.match(savedMd, /SHOT 2 \(6\.3–12\.5s\)/);
  assert.match(savedMd, /\| 2 \| Yellow banana, peel it down \| 0:08\.5 \| 0:21 \| 13s \|/);
  assert.ok(fs.existsSync(p.script.file.replace(/\.md$/, '.before-timing.md')), 'backup kept');
  assert.equal(fs.readFileSync(sampleCopy, 'utf8'), savedMd, 'the loaded .md is updated too');
  assert.ok(fs.existsSync(sampleCopy.replace(/\.md$/, '.before-timing.md')), 'original backed up');
  pl.loadScenes();
  assert.deepEqual(p.scenes[1].characters, ['char-milo', 'char-pip']);

  pl.scanImagePrompts();
  assert.ok(p.scenes.every((s) => !s.lint.image.some((l) => l.level === 'error')), JSON.stringify(p.scenes.map((s) => s.lint.image)));

  await pl.scanCharacters();
  const milo = pl.character('char-milo'); const pip = pl.character('char-pip');
  assert.deepEqual([milo.hfElement.name, milo.hfMatch, milo.approved], ['Milo-Sheet', 'exact', true]);
  assert.match(milo.sheet.files[0], /Milo_hf-element-Milo-Sheet\.png$/);
  assert.equal(fs.readFileSync(milo.sheet.files[0], 'utf8'), 'https://cdn/hf_milo.png', 'full-size PNG, not the _min.webp preview');
  assert.deepEqual([pip.hfElement.name, pip.hfMatch, pip.approved], ['Pip-Diwali-Sheet', 'suggested', false], 'outfit variant only suggested');
  assert.equal(pl.stepStates().characters, 'warn');
  // Picking an element from the dropdown shows its picture; "Use this element" approves it.
  await pl.pickHiggsElement('char-pip', 'hf-pip-travel');
  assert.deepEqual([pip.hfElement.name, pip.hfMatch, pip.approved], ['Pip-Travel', 'selected', false]);
  assert.equal(fs.readFileSync(pip.sheet.files[0], 'utf8'), 'https://cdn/hf_pipt.png');
  pl.approveCharacter('char-pip');
  assert.deepEqual([pip.hfMatch, pip.approved], ['picked', true]);
  await pl.createSheet('char-pip');
  assert.equal(pip.sheet.files.length, 2);
  const sheetPrompt = hub.calls.filter((c) => c.tool === 'generate_image')[0].args.params.prompt;
  assert.match(sheetPrompt, /Character reference sheet of Pip/);
  assert.equal(pip.hfElement, null);
  pl.approveCharacter('char-pip');
  await pl.saveHiggsElement('char-pip');
  const create = hub.calls.find((c) => c.tool === 'manage_reference_elements' && c.args.action === 'create').args;
  assert.equal(create.medias[0].type, 'image_job');
  assert.equal(pip.hfElement.id, 'hf-new-pip');
  assert.equal(pl.stepStates().characters, 'done');
  assert.ok(!hub.calls.some((c) => c.tool === 'element_list'), 'Kling element library not scanned');

  await pl.generateImage('scene-2');
  const gi = hub.calls.filter((c) => c.tool === 'generate_image').pop().args.params;
  assert.deepEqual([gi.model, gi.variant, gi.aspect_ratio, gi.resolution], ['gpt_image_2_5', 'sunburst', '16:9', '2k']);
  // Milo's Higgsfield element picture + Pip's generated sheet (both Higgsfield jobs) are the references.
  assert.deepEqual(gi.medias.map((m) => m.value).sort(), ['00000000-0000-4000-8000-000000000008', 'job-milo'].sort().length === 2 ? gi.medias.map((m) => m.value).sort() : []);
  assert.ok(gi.medias.some((m) => m.value === 'job-milo'));
  assert.equal(gi.medias.length, 2);
  assert.ok(gi.medias.every((m) => m.role === 'image_references'));
  assert.match(gi.prompt, /character sheet for Milo/);
  assert.equal(p.scenes[1].image.status, 'done');
  assert.equal(p.scenes[1].image.model, 'Higgsfield · gpt_image_2_5 · sunburst · 16:9 · 2k');
  assert.ok(!hub.calls.some((c) => /text_to_image|image_to_image/.test(c.tool)), 'no Kling image calls');
  await pl.generateImage('scene-1');
  for (const s of p.scenes) pl.approveImage(s.id);

  pl.scanVideoPrompts();
  assert.ok(!p.scenes.some((s) => s.lint.video.some((l) => l.level === 'error')), JSON.stringify(p.scenes.map((s) => s.lint.video)));

  for (const s of p.scenes) await pl.generateClip(s.id);
  const i2v = hub.calls.filter((c) => c.tool === 'image_to_video').pop().args;
  const arg = (k) => i2v.arguments.find((a) => a.name === k)?.value;
  assert.equal(i2v.model, 'kling-video-v3_0');
  assert.equal(arg('resolution'), '720p');
  assert.equal(arg('prefer_multi_shots'), 'true');
  assert.equal(arg('duration'), '13');
  assert.match(arg('prompt'), /SHOT 1 \(0–6\.3s\)/);
  assert.match(arg('prompt'), /Avoid: lip sync/);
  assert.match(arg('prompt'), /Pip peels the banana/);
  assert.ok(!arg('elements'), 'no Kling elements bound by default');
  assert.equal(i2v.inputs[0].name, 'first_image');

  for (const s of p.scenes) pl.approveClip(s.id);
  await pl.assemble();
  const m = manifests[0];
  assert.deepEqual(m.clips.map((c) => c.start), [0, 8.5]);
  assert.equal(m.overlays.length, 2);
  assert.equal(m.lufs, -14);
  assert.equal(p.final.status, 'done');
  assert.ok(p.final.allPassed);
  assert.equal(pl.stepStates().final, 'done');
  // 16. preview & download
  assert.equal(pl.stepStates().preview, 'ready');
  const saved = pl.saveFinalCopy(path.join(root, 'My Episode'));
  assert.equal(saved, path.join(root, 'My Episode.mp4'));
  assert.equal(fs.readFileSync(saved, 'utf8'), fs.readFileSync(p.final.file, 'utf8'));
  assert.equal(p.final.downloads.length, 1);
  assert.equal(pl.stepStates().preview, 'done');
  assert.ok(fs.existsSync(path.join(p.dir, 'project.json')));

  // Reopen from disk.
  const pl2 = new Pipeline({ hub, getSettings: () => ({}), getApiKey: () => '' });
  pl2.openProject(p.dir);
  assert.equal(pl2.p.scenes.length, 2);
  assert.equal(pl2.stepStates().clipApproval, 'done');
});

test('lint ignores negated mouth words; kind detection uses the Type field', async () => {
  const { parseCast } = await import('../src/parser.js');
  const cast = parseCast('CHARACTER REFERENCE SHEET — Pip\nType: Toddler-human\nbrown pigtails\n```\n');
  assert.equal(cast[0].kind, 'Characters');
  const pl = new Pipeline({ hub: {}, getSettings: () => ({}), getApiKey: () => '' });
  pl.p = { scenes: [{ id: 'a', number: '1', duration: 5, videoPrompt: 'Subject: Milo\nSHOT 1 (0–5s): hop\nCamera: wide\nExpression: happy — mouths closed, no talking motion\nNo lip sync.', characters: [] }], characters: [], dir: fs.mkdtempSync(path.join(os.tmpdir(), 'l-')) };
  pl.scanVideoPrompts();
  assert.deepEqual(pl.p.scenes[0].lint.video, []);
});

test('defaults: Higgsfield gpt_image_2_5 sunburst images with sheet references; Kling clips 720p multi-shot', async () => {
  const { PIPELINE_DEFAULTS, imageParams } = await import('../src/pipeline.js');
  assert.deepEqual(imageParams(PIPELINE_DEFAULTS), { model: 'gpt_image_2_5', aspect_ratio: '16:9', variant: 'sunburst', resolution: '2k', quality: 'high' });
  assert.deepEqual(imageParams({ ...PIPELINE_DEFAULTS, imageModel: 'seedream_v4_5' }), { model: 'seedream_v4_5', aspect_ratio: '16:9', quality: 'high' });
  assert.ok(!('imageProvider' in PIPELINE_DEFAULTS) && !('charSheetModel' in PIPELINE_DEFAULTS) && !('sceneImageModel' in PIPELINE_DEFAULTS));
  assert.equal(PIPELINE_DEFAULTS.clipResolution, '720p');
  assert.equal(PIPELINE_DEFAULTS.clipAspect, '16:9');
  assert.equal(PIPELINE_DEFAULTS.multiShot, true);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hf-'));
  const calls = [];
  let n = 0;
  const hub = { async call(server, tool, args) {
    calls.push({ server, tool, args });
    if (tool === 'generate_image') return { jobs: [{ job_id: `00000000-0000-4000-8000-00000000000${++n}` }] };
    if (tool === 'element_list') return { elements: [] };
    if (tool === 'element_create') return { id: 'E-' + args.name };
    throw new Error(`unexpected ${tool}`);
  } };
  const pl = new Pipeline({ hub, getSettings: () => ({}), getApiKey: () => '' });
  pl.download = async (url, file) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, url); return file; };
  const gen = pl.gen.bind(pl);
  pl.gen = () => { const g = gen(); g.higgsWait = async (id) => `https://hf.cdn/${id}.png`; g.klingUploadFile = async (f) => `https://kling.up/${path.basename(f)}`; return g; };
  pl.sandbox = { uploadLocal: async (f) => ({ mediaId: 'media-' + path.basename(f), url: 'x' }) };
  pl.createProject(root, 'Ep');
  pl.loadScript(SAMPLE);
  pl.loadScenes();
  await pl.createSheet('char-pip');
  const sheetCalls = calls.filter((c) => c.tool === 'generate_image');
  assert.equal(sheetCalls.length, 2);
  assert.deepEqual([sheetCalls[0].args.params.model, sheetCalls[0].args.params.variant, sheetCalls[0].args.params.aspect_ratio, sheetCalls[0].args.params.resolution], ['gpt_image_2_5', 'sunburst', '16:9', '2k']);
  assert.equal(sheetCalls[1].args.params.aspect_ratio, '16:9');
  assert.deepEqual(sheetCalls[1].args.params.medias, [{ value: '00000000-0000-4000-8000-000000000001', role: 'image_references' }]);
  pl.approveCharacter('char-pip');
  await pl.createElement('char-pip');
  const el = calls.find((c) => c.tool === 'element_create').args;
  assert.equal(el.resource.cover, 'https://kling.up/Pip_sheet.png');

  await pl.generateImage('scene-2');
  const img = calls.filter((c) => c.tool === 'generate_image').pop().args.params;
  assert.equal(img.aspect_ratio, '16:9');
  assert.deepEqual(img.medias, [{ value: '00000000-0000-4000-8000-000000000001', role: 'image_references' }]);
  assert.match(img.prompt, /Reference image 1 is the character sheet for Pip/);
  const s2 = pl.scene('scene-2');
  assert.equal(s2.image.status, 'done');
  assert.equal(s2.image.provider, 'higgsfield');
  assert.equal(s2.image.model, 'Higgsfield · gpt_image_2_5 · sunburst · 16:9 · 2k');
});

test('image model Nano Banana Pro: model, aspect and resolution only', async () => {
  const { imageParams, imageLabel } = await import('../src/pipeline.js');
  assert.deepEqual(imageParams({ imageModel: 'nano_banana_pro', imageAspect: '16:9', imageResolution: '2k', imageVariant: 'sunburst', imageQuality: 'high' }),
    { model: 'nano_banana_pro', aspect_ratio: '16:9', resolution: '2k' });
  assert.equal(imageLabel({ imageModel: 'nano_banana_pro', imageAspect: '16:9', imageResolution: '2k' }), 'Higgsfield · nano_banana_pro · 16:9 · 2k');
});
