import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseScript, composeVideoPrompt, fileTag } from '../src/parser.js';

const md = fs.readFileSync(new URL('../samples/example-episode.md', import.meta.url), 'utf8');

test('parses title, shared negative and scenes', () => {
  const r = parseScript(md);
  assert.equal(r.title, 'Episode 70 — Fruit Colors Song');
  assert.match(r.sharedNegative, /^lip sync, talking/);
  assert.equal(r.scenes.length, 2);
  const [s1, s2] = r.scenes;
  assert.equal(s1.number, '1');
  assert.equal(s1.name, 'Kitchen hello');
  assert.equal(s1.timecode, '0:00–0:07');
  assert.equal(s1.duration, 7);
  assert.match(s1.imagePrompt, /^Bright pastel/);
  assert.ok(!s1.imagePrompt.endsWith('"'));
  assert.match(s1.videoPrompt, /^Subject: Milo, red apple\nSHOT 1/);
  assert.ok(!/Duration|Scene negative/.test(s1.videoPrompt));
  assert.equal(s1.sceneNegative, 'no other fruit on the counter');
  assert.equal(s2.duration, 12);
  assert.ok(!/YouTube|Title:/.test(s2.videoPrompt), 'scene ends at next top-level section');
});

test('composes the video prompt with negatives', () => {
  const r = parseScript(md);
  const p = composeVideoPrompt(r.scenes[0], r.sharedNegative);
  assert.match(p, /Avoid: lip sync, .*no other fruit on the counter\.$/);
  assert.ok(!/Avoid/.test(composeVideoPrompt(r.scenes[0], r.sharedNegative, { includeNegatives: false })));
});

test('file tag follows NN_Tag naming', () => {
  assert.equal(fileTag(parseScript(md).scenes[1]), '02_BananaSlip');
});

test('loose format: inline labels, colon headings', () => {
  const r = parseScript(`## Scene 1: Sunrise\nImage prompt: a red sun over hills\nVideo prompt: the sun rises slowly (5s)\n\n## Scene 2: Night\n**Image Prompt:** moon\n**Video Prompt:** stars twinkle\n`);
  assert.equal(r.scenes.length, 2);
  assert.equal(r.scenes[0].name, 'Sunrise');
  assert.equal(r.scenes[0].imagePrompt, 'a red sun over hills');
  assert.equal(r.scenes[1].imagePrompt, 'moon');
  assert.equal(r.scenes[1].videoPrompt, 'stars twinkle');
});

test('Claude Docs export format: fenced prompts, escapes, aliases, fenced locks', async () => {
  const { parseCast, parseStyleLocks, parseLyrics, charactersInScene } = await import('../src/parser.js');
  const { proposeTimings } = await import('../src/timing.js');
  const doc = fs.readFileSync(new URL('../samples/claude-doc-export.md', import.meta.url), 'utf8');
  const r = parseScript(doc);
  assert.equal(r.scenes.length, 1);
  const s = r.scenes[0];
  assert.equal(s.name, 'Splash! [v2]');
  assert.equal(s.duration, 6);
  assert.match(s.imagePrompt, /^3D CGI .* bath mat\.$/);
  assert.ok(!s.imagePrompt.includes('```'));
  assert.equal(s.sceneNegative, 'water on the floor, extra kittens');
  assert.equal(r.sharedNegative, 'lip sync, talking, extra characters, text, watermark');
  assert.equal(parseStyleLocks(doc).sceneStyleLock, '3D CGI stylized animation, bright vivid colors, no text.');
  const cast = parseCast(doc);
  assert.deepEqual(cast.map((c) => [c.name, c.aliases]), [['Milo', ['Milo']], ['Coco the kitten', ['Coco the kitten', 'Coco']]]);
  assert.match(cast[1].description, /^Coco, a tiny calico kitten/);
  assert.deepEqual(charactersInScene(s, cast).map((c) => c.name), ['Milo', 'Coco the kitten']);
  const lyrics = parseLyrics(doc);
  const props = proposeTimings([{ ...s, id: 'a', lyrics: lyrics['1'] }, { id: 'b', number: '2', timecode: '0:06.0–0:10.0', lyrics: '' }],
    { duration: 12, words: [['Splash', 0.8, 1.1], ['splash', 1.2, 1.5], ['Bath', 1.6, 1.9], ['time', 2, 2.3]] });
  assert.equal(props[0].method, 'lyrics');
});

test('stripEditing: "Editing:" notes are not sent to Kling', async () => {
  const { stripEditing, composeVideoPrompt } = await import('../src/parser.js');
  const vp = 'Subject: Gobbles\nSHOT 1 (0–3 s): shake.\nCamera: push-in.\nEditing: hard cut on the beat,\n  hold 0.5 s on the last frame.\nNo lip sync.';
  assert.equal(stripEditing(vp), 'Subject: Gobbles\nSHOT 1 (0–3 s): shake.\nCamera: push-in.\nNo lip sync.');
  assert.equal(stripEditing('Camera: static wide. Editing: crossfade into 8B.\nNo lip sync.'), 'Camera: static wide.\nNo lip sync.');
  assert.equal(stripEditing('**Editing:** match cut\n\nSHOT 2: stomp.'), 'SHOT 2: stomp.');
  assert.doesNotMatch(composeVideoPrompt({ videoPrompt: vp }, 'blurry'), /Editing|hard cut/);
  assert.equal(stripEditing('Subject: Milo is editing a photo.'), 'Subject: Milo is editing a photo.');
});

test('editingOverlays: on-screen text from scene "Editing:" notes', async () => {
  const { parseScript, editingOverlays } = await import('../src/parser.js');
  const md = '# Ep\n\n### Scene 3 — Monday — 0:21.0–0:28.0 (generate 7s)\n\n**Video Prompt**\n\n```\nSubject: Milo\nSHOT 1 (0–7 s): wave.\nEditing: day chip "MONDAY" top (0.5–3 s); real SFX "moo" at 2 s. Name chip "Milo" at 4 s\nNo lip sync.\n```\n\n**Editing:** caption "Happy Monday!" lower third\n';
  const ov = editingOverlays(parseScript(md).scenes).map((o) => [o.text, o.start, o.end, o.position]);
  assert.deepEqual(ov, [['MONDAY', 21.5, 24, 'top'], ['Milo', 25, 28, 'bottom'], ['Happy Monday!', 21.3, 27.7, 'lower-third']]);
});

test('Intro / Outro scenes ("### Intro A — …") are scenes too', async () => {
  const { parseScript, fileTag } = await import('../src/parser.js');
  const md = '# Johny\n\n### Intro A — Hello! Where is the sugar? — 0:00.0–0:07.5 (generate 8s, trim to 7.5s)\n\n**Image Prompt**\n\n```\nPapa Leo waves.\n```\n\n**Video Prompt**\n\n```\nSubject: Papa Leo\nNo lip sync.\n```\n\n### Intro B — Who ate the sugar? — 0:07.5–0:14.4 (generate 7s, trim to 6.9s)\n\n**Start image:** the last clean frame of Intro A.\n\n**Video Prompt**\n\n```\nSubject: Papa\nNo lip sync.\n```\n\n### Scene 1 — Johny — 0:14.4–0:22.0 (7.6 s, generate 8 s)\n\n**Image Prompt**\n\n```\nJohny.\n```\n\n**Video Prompt**\n\n```\nSubject: Johny\n```\n\n## 10. Outro notes\n\nNot a scene.\n';
  const sc = parseScript(md).scenes;
  assert.deepEqual(sc.map((s) => [s.number, s.name, s.timecode, s.duration]), [
    ['Intro A', 'Hello! Where is the sugar?', '0:00.0–0:07.5', 7.5], ['Intro B', 'Who ate the sugar?', '0:07.5–0:14.4', 6.9], ['1', 'Johny', '0:14.4–0:22.0', 7.6]]);
  assert.deepEqual([sc[1].startImage.from, sc[1].startImage.mode], ['Intro A', 'lastFrame']);
  assert.match(fileTag(sc[0]), /^IntroA_/);
});

test('re-timing an Intro scene heading keeps "(generate Ns, trim to Ns)"', async () => {
  const { retimeScene } = await import('../src/scriptEdit.js');
  const md = '### Intro A — Hello! — 0:00.0–0:07.5 (generate 8s, trim to 7.5s)\n\n**Video Prompt**\n\n```\nSHOT 1 (0–7.5 s): wave.\n```\n';
  const out = retimeScene(md, 'Intro A', { start: 0, end: 7.5, duration: 7.5 }, { start: 0, end: 7.0, duration: 7.0 });
  assert.match(out.split('\n')[0], /^### Intro A — Hello! — 0:00\.0–0:07\.0 \(generate 7s, trim to 7s\)$/);
});

test('edit-only segments and When/Where overlay tables (Johny Johny layout)', async () => {
  const { parseCutaways, parseOverlays } = await import('../src/parser.js');
  const md = [
    '### Final Cut Timing (measured)', '',
    '| Scene | Covers | Start | End | Clip length | Generate at |', '| --- | --- | --- | --- | --- | --- |',
    '| Intro A Hello | Hello | 0:00.0 | 0:07.5 | 7.5s | 8s |',
    '| Promise peeks | Sugar! Cookies! | 0:14.4 | 0:18.6 | 4.2s | **No new clip**: one peek per word, from Scenes 2, 4, 6, 9 |',
    '| Title card | Johny | 0:18.6 | 0:21.6 | 3.0s | **Editing**: title + logo over a still of Intro A |',
    '| Recap | Chorus | 2:01.6 | 2:10.6 | 9.0s | **No new clip**: 5 cuts from Scenes 2, 4, 6, 9, 11 |', '',
    '### Recap — 2:01.6–2:10.6 (no new clip)', '',
    'Cut the chorus: Sugar 2:01.6–2:03.4 (Scene 2, nose boop); Cookies 2:03.4–2:04.7 (Scene 4). Then "Ha!" from 2:06.2 to 2:10.6, on Scene 11\'s high-five.', '',
    '## 10. On-Screen Text (editing only)', '',
    '| Overlay | When (measured) | Where |', '| --- | --- | --- |',
    '| Title card: "Johny Johny Yes Papa" + logo | 0:18.6–0:21.6 | Top half |',
    '| Name chip (JOHNY, PIP) | On each verse\'s first line: 0:27.8, 0:44.0 | Top-left |',
    '| Big "?" | Intro B question (0:10.7–0:12.2) and Scene 7 freeze-frame (\\~1:15.3) | Top center |',
    '| Logo corner bug | From 0:21.6 | Top-right |',
  ].join('\n');
  const c = parseCutaways(md).map((x) => [x.start, x.end, x.source, x.still]);
  assert.deepEqual(c, [[14.4, 15.45, '2', false], [15.45, 16.5, '4', false], [16.5, 17.55, '6', false], [17.55, 18.6, '9', false],
    [18.6, 21.6, 'Intro A', true], [121.6, 123.4, '2', false], [123.4, 124.7, '4', false], [126.2, 130.6, '11', false]]);
  const o = parseOverlays(md).map((x) => [x.text, x.start, x.end, x.position]);
  assert.deepEqual(o, [['Johny Johny Yes Papa', 18.6, 21.6, 'top'], ['JOHNY', 27.8, 30.8, 'top-left'], ['PIP', 44, 47, 'top-left'], ['?', 10.7, 12.2, 'top'], ['?', 75.3, 78.3, 'top']]);
});
