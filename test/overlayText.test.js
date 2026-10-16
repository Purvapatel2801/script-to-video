import test from 'node:test';
import assert from 'node:assert/strict';
import { words, typoChecks, overlayIssues } from '../src/overlayText.js';

test('overlay words and typo checks', () => {
  assert.deepEqual(words("Gobbles's Turkey Dance!"), ['Gobbles', 'Turkey', 'Dance']);
  assert.deepEqual(typoChecks('Happy Thanksgiving!'), []);
  assert.match(typoChecks('Shake the the feathers').join(), /repeated word/);
  assert.match(typoChecks('Hello  friends').join(), /double space/);
  assert.match(typoChecks('Hello , friends').join(), /space before punctuation/);
  assert.match(typoChecks('"Stomp your feet!').join(), /unmatched quote/);
});

test('overlayIssues skips known names and uses the dictionary', () => {
  const dict = new Set(['happy', 'thanksgiving', 'dance', 'with']);
  const isMisspelled = (w) => !dict.has(w.toLowerCase());
  const r = overlayIssues('Happy Thanksgivng! Dance with Gobbles', { isMisspelled, known: ['Gobbles the Turkey'] });
  assert.deepEqual(r.misspelled, ['Thanksgivng']);
});
