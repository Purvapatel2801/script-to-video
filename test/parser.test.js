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
