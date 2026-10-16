import test from 'node:test';
import assert from 'node:assert/strict';
import { matchElement, normalizeElement, fullImageUrl, stem } from '../src/elements.js';

// Names taken from a real Higgsfield Elements library (newest first).
const LIB = ['Old-MacDonald-Char-Sheet', 'Helicopter-Sheet', 'TowTruck-Sheet', 'Ambulance-Sheet', 'PoliceCar-Sheet', 'FireTruck-Sheet',
  'Coins-Prop-Sheet', 'Oinky-Char-Sheet', 'Mama-Rosie-Diwali-Sheet', 'Mama-Rosie-Travel', 'BunnyHop-Diwali-Sheet', 'Pip-Diwali-Sheet',
  'Milo-Diwali-Sheet', 'Mira-Char-Sheet', 'Grandpa-Sam-New', 'Mama-Rosie-aprone', 'Owl', 'Coco-the-Calico-Kitten', 'Hoppy']
  .map((name, i) => normalizeElement({ id: `id-${i}`, name, status: 'completed', created_at: 1000 - i,
    medias: [{ id: `job-${i}`, url: `https://cdn/x/hf_${i}_min.webp`, type: 'image_job' }] }));

const m = (c) => { const r = matchElement(c, LIB); return [r.best?.name || null, r.how]; };

test('script element names win, then exact names; loose matches are only suggestions', () => {
  assert.deepEqual(m({ name: 'Fire Truck', aliases: ['Fire Truck'], elementName: 'FireTruck-Sheet' }), ['FireTruck-Sheet', 'script']);
  assert.deepEqual(m({ name: 'Rescue Helicopter', aliases: ['Rescue Helicopter', 'Helicopter'] }), ['Helicopter-Sheet', 'exact']);
  assert.deepEqual(m({ name: 'Grandpa Sam', aliases: ['Grandpa Sam'] }), ['Grandpa-Sam-New', 'exact']);
  // Script names "Coco-Char-Sheet", library only has "Coco-the-Calico-Kitten": fall back to a suggestion.
  assert.deepEqual(m({ name: 'Coco the kitten', aliases: ['Coco the kitten', 'Coco'], elementName: 'Coco-Char-Sheet' }), ['Coco-the-Calico-Kitten', 'suggested']);
  // Only an outfit variant exists → suggested, never auto-approved.
  assert.deepEqual(m({ name: 'Milo', aliases: ['Milo'] }), ['Milo-Diwali-Sheet', 'suggested']);
  assert.deepEqual(m({ name: 'Mama Rosie', aliases: ['Mama Rosie'] }), ['Mama-Rosie-Diwali-Sheet', 'suggested']);
  assert.deepEqual(m({ name: 'Gobbles the Turkey', aliases: ['Gobbles the Turkey', 'Gobbles'] }), [null, null]);
  assert.equal(matchElement({ name: 'Mama Rosie', aliases: ['Mama Rosie'] }, LIB).candidates.length, 3);
});

test('helpers', () => {
  assert.equal(stem('Coco-Char-Sheet'), 'coco');
  assert.equal(fullImageUrl('https://cdn/u/hf_1_abc_min.webp'), 'https://cdn/u/hf_1_abc.png');
  assert.equal(LIB[0].cover, 'https://cdn/x/hf_0.png');
});

test('parseCast: sheet prompt blocks from the .md', async () => {
  const { parseCast } = await import('../src/parser.js');
  const md = [
    '```', 'CHARACTER REFERENCE SHEET — Gobbles the Turkey', '1. PROFILE: dancing turkey.', '8. DO NOT CHANGE: red wattle.', '```', '',
    '```', 'Locked description: Gobbles, a round brown turkey with a fan of orange and gold tail feathers', '```', '',
    '**Gobbles turnaround prompt**', '', '```', '3D CGI stylized animation, turnaround sheet on a light background', '```',
  ].join('\n');
  const g = parseCast(md).find((c) => c.name === 'Gobbles the Turkey');
  assert.match(g.sheetSpec, /DO NOT CHANGE: red wattle/);
  assert.match(g.locked, /^Gobbles, a round brown turkey/);
  assert.match(g.sheetPrompt, /^3D CGI stylized animation/);
});
