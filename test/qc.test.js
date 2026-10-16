import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QualityChecker } from '../src/qc.js';

test('QC builds a vision request with reference sheets and parses the verdict', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-'));
  const png = path.join(dir, 'a.png'); fs.writeFileSync(png, Buffer.from([137, 80, 78, 71]));
  const qc = new QualityChecker({ apiKey: 'test' });
  let req;
  qc.client.beta.messages.parse = async (r) => { req = r; return { stop_reason: 'end_turn', parsed_output: { pass: false, score: 40, issues: [{ severity: 'major', category: 'text_or_logo', description: 'Sign with letters', frame: '' }], fix_prompt: 'fixed', summary: 'text visible' } }; };
  const v = await qc.checkImage({ scene: { number: '1', name: 'Kitchen', imagePrompt: 'p' }, image: { file: png }, characters: [{ name: 'Milo', file: png }] });
  assert.equal(v.pass, false);
  assert.equal(req.model, 'claude-opus-5-5');
  assert.equal(req.fallbacks, 'default');
  assert.deepEqual(req.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(req.output_config.effort, 'high');
  assert.ok(req.output_config.format);
  const blocks = req.messages[0].content;
  assert.equal(blocks.filter((b) => b.type === 'image').length, 2);
  assert.equal(blocks.find((b) => b.type === 'image').source.media_type, 'image/png');

  qc.client.beta.messages.parse = async () => ({ stop_reason: 'refusal', parsed_output: null });
  const r = await qc.checkClip({ scene: { number: '2', name: 'x' }, prompt: 'p', sheets: [{ base64: 'AA==', mediaType: 'image/jpeg' }], tech: {} });
  assert.equal(r.refused, true);
});
