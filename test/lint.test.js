import test from 'node:test';
import assert from 'node:assert/strict';
import { Pipeline } from '../src/pipeline.js';

const BASE = 'Bright 3D style, no text, no letters, no numbers, no logos. Full 16:9 frame, medium wide shot. Everyone fully in frame, nobody cropped by a frame edge. ';

function lint(prompt) {
  const pl = new Pipeline({ hub: {}, getSettings: () => ({}), getApiKey: () => '' });
  pl.save = () => {};
  pl.p = { script: {}, characters: [{ id: 'milo', name: 'Milo', aliases: ['Milo'], kind: 'Characters' }, { id: 'wob', name: 'Wobbles the duckling', aliases: ['Wobbles the duckling', 'Wobbles'], kind: 'Animals' }],
    scenes: [{ id: 's1', number: '1', imagePrompt: BASE + prompt, videoPrompt: '', lint: {} }] };
  pl.scanImagePrompts();
  return pl.p.scenes[0].lint.image.filter((l) => l.level !== 'info').map((l) => l.msg);
}

test('no false alarms on rule-following wording', () => {
  for (const p of [
    'No signs, no writing. Milo waves.',
    'Milo stands on the sidewalk behind the curb, never on the road.',
    'Milo holds up a flat palm like a friendly stop sign.',
    'On the crosswalk: Wobbles the duckling, about as tall as Milo\'s knee.',
    'The left door hinged on its left edge. Milo smiles with a closed mouth.',
    'The Police Car is stopped on the road; Milo waits on the grass.',
  ]) assert.deepEqual(lint(p), [], p);
});

test('still catches real text, mouth and safety problems', () => {
  assert.match(lint('A wooden sign above the door.')[0], /"sign" may make the model render text/);
  assert.match(lint('Milo wears a shirt with the number 5.')[0], /"number"/);
  assert.match(lint('Milo is singing into a spoon.')[0], /"singing" conflicts with the closed-mouth rule/);
  assert.match(lint('Milo stands at the top of the stairs.')[0], /Toddler safety: "top of the stairs"/);
  assert.match(lint('Milo stands on a stool next to the hot stove.')[0], /Toddler safety: "hot stove"/);
  assert.match(lint('The children run across the road to the park.')[0], /Toddler safety: "across the road"/);
});

test('mouthWords: flags eating/singing, skips negated, pretend and mouth-closed uses', async () => {
  const { mouthWords } = await import('../src/pipeline.js');
  assert.deepEqual(mouthWords('Gobbles eats a seed happily.').map((m) => m.word), ['eats']);
  assert.match(mouthWords('Gobbles eats a seed.')[0].suggestion, /rubs tummy/);
  assert.deepEqual(mouthWords('Milo pretends to eat corn. No talking. Pip sings with mouth closed.'), []);
});
