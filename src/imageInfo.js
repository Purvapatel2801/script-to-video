// Reads an image's format and pixel size from its header (PNG, JPEG, WebP), without decoding it.
import fs from 'node:fs';

export function imageInfo(file) {
  const b = fs.readFileSync(file);
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { format: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20), bytes: b.length };
  if (b.length > 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = b.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return { format: 'webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3), bytes: b.length };
    if (chunk === 'VP8L') { const v = b.readUInt32LE(21); return { format: 'webp', width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1, bytes: b.length }; }
    if (chunk === 'VP8 ') return { format: 'webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff, bytes: b.length };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      const len = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { format: 'jpeg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5), bytes: b.length };
      i += 2 + len;
    }
  }
  return { format: 'unknown', width: 0, height: 0, bytes: b.length };
}

const LONG_SIDE = { '1k': 1024, '2k': 2048, '4k': 4096 };

// Free checks for a generated scene image: readable, right shape, roughly the asked-for size, not a tiny/blank file.
export function technicalImageCheck(file, { aspect = '16:9', resolution = '2k' } = {}) {
  const issues = [];
  let info;
  try { info = imageInfo(file); } catch (err) { info = null; issues.push(`cannot read the image file (${err.message})`); }
  if (info && !info.width) issues.push('not a readable PNG/JPEG/WebP image');
  if (info?.width) {
    const [aw, ah] = aspect.split(':').map(Number);
    const want = aw / ah;
    const got = info.width / info.height;
    if (Math.abs(got - want) / want > 0.03) issues.push(`aspect ratio ${info.width}×${info.height} (${got.toFixed(2)}) is not ${aspect} (${want.toFixed(2)})`);
    const long = Math.max(info.width, info.height);
    const need = LONG_SIDE[resolution] || 1024;
    if (long < need * 0.6) issues.push(`only ${long}px on the long side — expected about ${need}px for ${resolution}`);
    // A flat or empty picture compresses to almost nothing.
    if (info.bytes < (info.width * info.height) / 400) issues.push(`file is very small (${Math.round(info.bytes / 1024)} KB) — the image may be blank`);
  }
  return {
    pass: !issues.length, tech: true, score: issues.length ? 0 : 100, info,
    summary: issues.length ? `Technical check failed: ${issues[0]}` : `Technical check passed: ${info.width}×${info.height} ${info.format}, ${Math.round(info.bytes / 1024)} KB. Look at the picture yourself before approving.`,
    issues: issues.map((d) => ({ severity: 'major', category: 'technical', description: d, frame: '' })),
    fix_prompt: null,
  };
}
