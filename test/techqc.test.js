import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { imageInfo, technicalImageCheck } from '../src/imageInfo.js';
import { Pipeline } from '../src/pipeline.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'techqc-'));
const png = (w, h, bytes = 200_000) => {
  const b = Buffer.alloc(bytes);
  b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4); b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  const f = path.join(dir, `${w}x${h}_${bytes}.png`); fs.writeFileSync(f, b); return f;
};
const webp = (w, h) => {
  const b = Buffer.alloc(200_000); b.write('RIFF', 0, 'ascii'); b.write('WEBP', 8, 'ascii'); b.write('VP8X', 12, 'ascii');
  b.writeUIntLE(w - 1, 24, 3); b.writeUIntLE(h - 1, 27, 3);
  const f = path.join(dir, `${w}x${h}.webp`); fs.writeFileSync(f, b); return f;
};
const jpeg = (w, h) => {
  const b = Buffer.alloc(200_000); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; b[3] = 0xc0; b.writeUInt16BE(17, 4); b[6] = 8;
  b.writeUInt16BE(h, 7); b.writeUInt16BE(w, 9);
  const f = path.join(dir, `${w}x${h}.jpg`); fs.writeFileSync(f, b); return f;
};

test('imageInfo reads PNG, WebP and JPEG sizes', () => {
  assert.deepEqual([imageInfo(png(2688, 1520)).width, imageInfo(png(2688, 1520)).height], [2688, 1520]);
  assert.deepEqual([imageInfo(webp(2048, 1152)).width, imageInfo(webp(2048, 1152)).height], [2048, 1152]);
  assert.deepEqual([imageInfo(jpeg(1920, 1080)).format, imageInfo(jpeg(1920, 1080)).width, imageInfo(jpeg(1920, 1080)).height], ['jpeg', 1920, 1080]);
});

test('technicalImageCheck: shape, size, blank', () => {
  assert.equal(technicalImageCheck(png(2688, 1520)).pass, true);
  assert.match(technicalImageCheck(png(1520, 2688)).summary, /aspect ratio/);
  assert.match(technicalImageCheck(png(800, 450, 50_000)).summary, /long side/);
  assert.match(technicalImageCheck(png(2688, 1520, 3000)).summary, /blank/);
  const bad = path.join(dir, 'bad.png'); fs.writeFileSync(bad, 'https://not-an-image');
  assert.equal(technicalImageCheck(bad).pass, false);
});

test('technical QC mode: no Claude call, no API key needed', async () => {
  const pl = new Pipeline({ hub: {}, getSettings: () => ({ qcMode: 'technical', imageAspect: '16:9', imageResolution: '2k' }), getApiKey: () => '' });
  pl.p = { dir, scenes: [{ id: 's1', number: '1', name: 'Hello', characters: [], image: { status: 'done', file: png(2688, 1520), attempt: 1 } }], characters: [] };
  pl.qc = () => { throw new Error('Claude must not be called'); };
  fs.mkdirSync(path.join(dir, 'qc'), { recursive: true });
  pl.save = () => {};
  const v = await pl.imageQc('s1');
  assert.equal(v.pass, true);
  assert.equal(pl.p.scenes[0].image.qc.mode, 'technical');
});
