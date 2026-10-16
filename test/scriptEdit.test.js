import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseScript } from '../src/parser.js';
import { retimeScene, splitScene, planSplit, describeSuggestion } from '../src/scriptEdit.js';

const DOC = `## Kling scenes

### Scene 6 — Wobbles crosses: plop! — 0:37.1–0:49.6 (12.5 s, generate 13 s)

**Image Prompt**

\`\`\`
3D CGI style. Full 16:9 frame. Wobbles waddles across the path.
\`\`\`

**Video Prompt**

\`\`\`
Subject: Wobbles, Milo. Nothing else on screen.
SHOT 1 (0–4.0 s, "Blue and white!"): Wobbles waddles in.
SHOT 2 (4.0–8.0 s, "Quack!"): Wobbles stops and flaps.
SHOT 3 (8.0–12.5 s, "Plop! Hooray!"): Wobbles plops into the puddle.
Camera: slow pan left.
No lip sync.
Scene negative (add after the shared negative prompt): extra ducks
Duration: 13s (final cut 12.5s; trim the end in editing).
\`\`\`

### Scene 7 — Next — 0:49.6–0:59.1 (9.5 s, generate 10 s)

**Image Prompt**

\`\`\`
x
\`\`\`

### Final Cut Timing

| Scene | Lyric lines covered | Start | End | Final length | Generate at |
| --- | --- | --- | --- | --- | --- |
| 6 | "Blue and white!" → "Quack, quack! Hooray!" | 0:37.1 | 0:49.6 | 12.5 s | 13 s |
| 7 | next | 0:49.6 | 0:59.1 | 9.5 s | 10 s |
`;

test('retime: heading, SHOT windows, Duration line and timing-table row', () => {
  const md = retimeScene(DOC, '6', { start: 37.1, end: 49.6, duration: 12.5 }, { start: 37.5, end: 51.5, duration: 14 });
  assert.match(md, /### Scene 6 — Wobbles crosses: plop! — 0:37\.5–0:51\.5 \(14 s, generate 14 s\)/);
  assert.match(md, /SHOT 2 \(4\.5–9 s, "Quack!"\)/);
  assert.match(md, /SHOT 3 \(9–14 s, "Plop! Hooray!"\)/);
  assert.match(md, /Duration: 14s \(final cut 14s;/);
  assert.match(md, /\| 6 \| "Blue and white!" → "Quack, quack! Hooray!" \| 0:37\.5 \| 0:51\.5 \| 14 s \| 14 s \|/);
  assert.match(md, /### Scene 7 — Next — 0:49\.6–0:59\.1/, 'other scenes untouched');
  const s6 = parseScript(md).scenes.find((s) => s.number === '6');
  assert.equal(s6.duration, 14);
});

test('split: a 20s scene becomes 6a + 6b at the nearest SHOT boundary, prompts and table follow', () => {
  const long = retimeScene(DOC, '6', { start: 37.1, end: 49.6, duration: 12.5 }, { start: 37.1, end: 57.1, duration: 20 });
  const { md, parts } = splitScene(long, '6', { start: 37.1, end: 57.1, duration: 20 });
  assert.deepEqual(parts.map((p) => [p.number, +p.start.toFixed(1), +p.end.toFixed(1)]), [['6a', 37.1, 49.9], ['6b', 49.9, 57.1]]);
  const scenes = parseScript(md).scenes;
  const a = scenes.find((s) => s.number === '6a');
  const b = scenes.find((s) => s.number === '6b');
  assert.ok(a && b);
  assert.match(a.name, /Wobbles crosses: plop! \(part 1\/2\)/);
  assert.match(a.videoPrompt, /SHOT 1 \(0–6\.4 s, "Blue and white!"\)[\s\S]*SHOT 2 \(6\.4–12\.8 s, "Quack!"\)/);
  assert.ok(!/Plop/.test(a.videoPrompt));
  assert.match(b.videoPrompt, /^Subject: Wobbles, Milo[\s\S]*SHOT 1 \(0–7\.2 s, "Plop! Hooray!"\)/);
  assert.equal(a.duration, 13);
  assert.equal(b.duration, 8);
  assert.equal(b.sceneNegative, 'extra ducks');
  assert.equal(b.imagePrompt, '');
  assert.deepEqual({ from: b.startImage.from, mode: b.startImage.mode }, { from: '6a', mode: 'lastFrame' });
  assert.match(md, /### Scene 6b[^\n]*\n\n\*\*Start image:\*\* the last clean frame of Scene 6a \(no new image needed\)\.\n\n\*\*Video Prompt\*\*/);
  assert.match(a.imagePrompt, /Wobbles waddles across the path/);
  assert.match(md, /\| 6a \| "Blue and white!".* \| 0:37\.1 \| 0:49\.9 \| 12\.8 s \| 13 s \|/);
  assert.match(md, /\| 6b \| \(continues Scene 6a\) \| 0:49\.9 \| 0:57\.1 \| 7\.2 s \| 8 s \|/);
  assert.ok(scenes.find((s) => s.number === '7'), 'next scene still there');
});

test('planSplit keeps every part between 3s and 15s', () => {
  for (const d of [15.5, 22, 31, 44.9]) {
    const parts = planSplit({ start: 0, end: d, duration: d });
    assert.ok(parts.every((p) => p.duration >= 3 && p.duration <= 15.0001), `${d}: ${parts.map((p) => p.duration)}`);
    assert.ok(Math.abs(parts.reduce((t, p) => t + p.duration, 0) - d) < 1e-6);
  }
});

test('suggestion summary names the split', () => {
  const s = describeSuggestion({ number: '6', changed: true, old: { start: 37.1, end: 49.6, duration: 12.5 }, new: { start: 37.1, end: 57.1, duration: 20 } },
    { videoPrompt: 'SHOT 1 (0–4 s): a\nSHOT 2 (4–8 s): b' });
  assert.match(s, /split into 2 scenes/);
});
