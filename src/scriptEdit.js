// Edits the episode's script .md in place for timing suggestions:
//  - re-time a scene (heading timecode/length, SHOT windows, Duration line, timing-table row)
//  - split a scene that is longer than Kling's clip limit into parts (6 → 6a, 6b …)

import { parseTime, SCENE_TOKEN, sceneNumberOf } from './parser.js';
import { SHOT_WINDOW, fmtRel, retimeDurationLine, retimeVideoPrompt } from './timing.js';
import { clipMax } from './clipModels.js';

const sceneLabel = (n) => (/^\d/.test(String(n ?? '')) ? `Scene ${n}` : String(n ?? '?')); // "Scene 8A", "Intro A"

export const MAX_CLIP = 15; // Kling 3.0 clip limit (seconds); the chosen model's limit is clipMax()

// (prefix)("Scene 8A" | "Intro A" …)(rest of the heading)
const SCENE_HEAD = new RegExp(`^(#{1,6}\\s*(?:\\*\\*)?\\s*)(${SCENE_TOKEN})\\b(.*)$`, 'i');
const TIME_RANGE = /(\d+:\d{2}(?:\.\d+)?)(\s*[–—-]\s*)(\d+:\d{2}(?:\.\d+)?)/;

// Formats seconds in the same style as an existing timecode ("0:07" or "0:37.1").
function fmtLike(sample, sec) {
  const m = Math.floor(sec / 60 + 1e-9);
  const rest = sec - m * 60;
  if ((sample && /\.\d/.test(sample)) || Math.abs(rest - Math.round(rest)) > 0.05) return `${m}:${rest.toFixed(1).padStart(4, '0')}`;
  return `${m}:${String(Math.round(rest)).padStart(2, '0')}`;
}

const genLen = (d) => Math.min(clipMax(), Math.max(3, Math.ceil(d - 0.05)));

// Line range [start, end) of the scene section with this number.
export function findSceneSection(lines, number) {
  let inFence = false;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*```/.test(lines[i])) inFence = !inFence;
    if (inFence) continue;
    const head = lines[i].match(/^(#{1,6})\s/);
    if (start < 0) {
      const m = lines[i].match(SCENE_HEAD);
      if (m && sceneNumberOf(m[2]).toLowerCase() === String(number).toLowerCase()) { start = i; level = (lines[i].match(/^#+/) || [''])[0].length; }
    } else if (head && head[1].length <= level) {
      return { start, end: i };
    }
  }
  return start < 0 ? null : { start, end: lines.length };
}

// New heading text for a scene: number, optional part label, timecode and "(X s, generate Y s)".
function rewriteHeading(line, { number, start, end, part }) {
  const m = line.match(SCENE_HEAD);
  if (!m) return line;
  let rest = m[3];
  const tr = rest.match(TIME_RANGE);
  const dur = end - start;
  if (tr) rest = rest.replace(TIME_RANGE, `${fmtLike(tr[1], start)}${tr[2]}${fmtLike(tr[3], end)}`);
  else rest = `${rest.replace(/\s*$/, '')} — ${fmtLike('', start)}–${fmtLike('', end)}`;
  // "(8.7 s, generate 9 s)" / "(7s)" → new lengths; add one if missing.
  if (/\(\s*generate\s*\d/i.test(rest)) {
    // "(generate 8s, trim to 7.5s)" → new generate length and trim
    rest = rest.replace(/(generate\s*)(\d+(?:\.\d+)?)(\s*s)/i, `$1${genLen(dur)}$3`).replace(/(trim\s+to\s*)(\d+(?:\.\d+)?)(\s*s)/i, `$1${fmtRel(dur)}$3`);
  } else if (/\(\s*\d+(?:\.\d+)?\s*s/.test(rest)) {
    rest = rest.replace(/\(\s*(\d+(?:\.\d+)?)(\s*s)/, `(${fmtRel(dur)}$2`).replace(/(generate\s*)(\d+(?:\.\d+)?)(\s*s)/i, `$1${genLen(dur)}$3`);
  } else {
    rest = `${rest.replace(/\s*(\*\*)?\s*$/, '')} (${fmtRel(dur)} s, generate ${genLen(dur)} s)${m[3].match(/\*\*\s*$/) ? '**' : ''}`;
  }
  if (part) {
    // "— Ladder goes up — 0:08…" → "— Ladder goes up (part 1/2) — 0:08…"
    rest = rest.replace(/^(\s*[—–:\-|]\s*)(.*?)(\s*[—–]\s*\d+:\d{2})/, (all, a, name, b) => `${a}${name.replace(/\s*\(part \d+\/\d+\)$/, '')} (part ${part})${b}`);
  }
  return `${m[1]}${/^Scene\s/i.test(m[2]) ? `${sceneLabel(number)}` : number}${rest}`;
}

// Final Cut Timing table: update (or split) the row for a scene.
function updateTimingTable(lines, number, parts) {
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\|/.test(lines[i]) || !/^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) continue;
    const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    const headers = cells(lines[i]).map((x) => x.toLowerCase().replace(/\*/g, ''));
    const si = headers.findIndex((x) => /^scene/.test(x));
    const st = headers.findIndex((x) => /start/.test(x));
    const en = headers.findIndex((x) => /end/.test(x));
    if (si < 0 || st < 0 || en < 0) continue;
    for (let j = i + 2; j < lines.length && /^\s*\|/.test(lines[j]); j++) {
      const row = cells(lines[j]);
      if ((row[si].match(/\d+[a-z]?/i) || [])[0]?.toLowerCase() !== String(number).toLowerCase()) continue;
      const newRows = parts.map((p) => {
        const r = [...row];
        r[si] = row[si].replace(/\d+[a-z]?/i, p.number);
        r[st] = fmtLike(row[st], p.start);
        r[en] = fmtLike(row[en], p.end);
        const unit = (cell) => (/\d\s+s/.test(cell) ? ' s' : 's');
        headers.forEach((h, k) => {
          if (/final|length|duration/.test(h) && /\d/.test(row[k])) r[k] = `${fmtRel(p.end - p.start)}${unit(row[k])}`;
          else if (/generate/.test(h) && /^\s*\d+(\.\d+)?\s*s\s*$/.test(row[k])) r[k] = `${genLen(p.end - p.start)}${unit(row[k])}`;
        });
        if (p.index > 0) r.forEach((c, k) => { if (/lyric/.test(headers[k])) r[k] = `(continues ${sceneLabel(parts[0].number)})`; });
        return `| ${r.join(' | ')} |`;
      });
      lines.splice(j, 1, ...newRows);
      return true;
    }
  }
  return false;
}

// Re-time one scene. old/new: {start, end, duration}.
export function retimeScene(md, number, oldRange, newRange) {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const sec = findSceneSection(lines, number);
  if (!sec) throw new Error(`${sceneLabel(number)} not found in the script.`);
  lines[sec.start] = rewriteHeading(lines[sec.start], { number, start: newRange.start, end: newRange.end });
  const body = lines.slice(sec.start + 1, sec.end).join('\n');
  const newBody = retimeVideoPrompt(body, oldRange || newRange, newRange);
  lines.splice(sec.start + 1, sec.end - sec.start - 1, ...newBody.split('\n'));
  updateTimingTable(lines, number, [{ number, start: newRange.start, end: newRange.end, index: 0 }]);
  return lines.join('\n');
}

// Picks split points: as few parts as needed (each ≤ the model's clip limit), snapped to SHOT boundaries when close.
export function planSplit(range, shotStarts = []) {
  const MAX = clipMax();
  const n = Math.ceil((range.duration - 0.05) / MAX);
  if (n <= 1) return [range];
  const cuts = [];
  for (let k = 1; k < n; k++) {
    const ideal = (range.duration * k) / n;
    const snap = shotStarts.filter((t) => t > 0.5 && t < range.duration - 0.5)
      .sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal))[0];
    let cut = snap != null && Math.abs(snap - ideal) <= range.duration / (2 * n) ? snap : ideal;
    const prev = cuts.length ? cuts[cuts.length - 1] : 0;
    cut = Math.max(cut, prev + 3, range.duration - MAX * (n - k));
    cut = Math.min(cut, prev + MAX);
    cuts.push(Math.round(cut * 10) / 10);
  }
  const bounds = [0, ...cuts, range.duration];
  return bounds.slice(0, -1).map((b, i) => ({ start: range.start + b, end: range.start + bounds[i + 1], duration: bounds[i + 1] - b, offset: b }));
}

// SHOT window start times (relative seconds) found in a scene section.
function shotStarts(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!/^\s*(?:[-*]\s*)?(?:\*\*)?SHOT\s*\d+/i.test(line)) continue;
    SHOT_WINDOW.lastIndex = 0;
    const m = SHOT_WINDOW.exec(line);
    if (m && !m[1].includes(':')) out.push(parseFloat(m[1]));
  }
  return out;
}

// Splits a scene into parts. Each part keeps the image prompt and the non-SHOT video lines; SHOT lines go
// to the part they start in, renumbered and re-timed relative to that part.
export function splitScene(md, number, range) {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const sec = findSceneSection(lines, number);
  if (!sec) throw new Error(`${sceneLabel(number)} not found in the script.`);
  const head = lines[sec.start];
  const bodyLines = lines.slice(sec.start + 1, sec.end);
  const plan = planSplit(range, shotStarts(bodyLines.join('\n')));
  if (plan.length === 1) return { md, parts: [] };
  // 6 → 6a, 6b … ; a labelled scene (Intro A) → Intro A1, Intro A2 …
  const numeric = /^\d+[a-z]?$/i.test(String(number));
  const base = String(number).replace(/[a-z]$/i, '');
  const letters = 'abcdefgh';
  const parts = plan.map((p, i) => ({ ...p, number: numeric ? `${base}${letters[i]}` : `${number}${i + 1}`, index: i }));

  const sections = parts.map((p, i) => {
    let shotNo = 0;
    const kept = [];
    for (const line of bodyLines) {
      const isShot = /^\s*(?:[-*]\s*)?(?:\*\*)?SHOT\s*\d+/i.test(line);
      if (!isShot) { kept.push(line); continue; }
      SHOT_WINDOW.lastIndex = 0;
      const m = SHOT_WINDOW.exec(line);
      const t0 = m && !m[1].includes(':') ? parseFloat(m[1]) : null;
      const inPart = t0 == null ? i === 0 : t0 >= p.offset - 0.05 && (i === parts.length - 1 || t0 < p.offset + p.duration - 0.05);
      if (!inPart) continue;
      shotNo += 1;
      let l = line.replace(/(SHOT\s*)\d+/i, `$1${shotNo}`);
      SHOT_WINDOW.lastIndex = 0;
      l = l.replace(SHOT_WINDOW, (all, a, g1, dash, g2, b, unit) => {
        if (a.includes(':')) return all;
        const na = Math.max(0, parseFloat(a) - p.offset);
        const nb = Math.min(p.duration, parseFloat(b) - p.offset);
        return `(${fmtRel(na)}${g1}${dash}${g2}${fmtRel(nb)}${unit || 's'}`;
      });
      kept.push(l);
    }
    let body = retimeDurationLine(kept.join('\n'), p.duration);
    if (i > 0) {
      // Later parts have no image of their own: they start from the previous part's last clip frame.
      const prevName = /^\d/.test(String(parts[i - 1].number)) ? `${sceneLabel(parts[i - 1].number)}` : parts[i - 1].number;
      const startLine = `**Start image:** the last clean frame of ${prevName} (no new image needed).`;
      const imgBlock = /(^|\n)[ \t]*(?:[-*]\s*)?(?:\*\*|__)?\s*(?:Image|Still|Keyframe|Seedream)\s+Prompt[\s\S]*?(?=\n[ \t]*(?:[-*]\s*)?(?:\*\*|__)?\s*(?:Video|Kling|Motion|Animation)\s+Prompt)/i;
      body = imgBlock.test(body) ? body.replace(imgBlock, `$1${startLine}\n`) : `${startLine}\n\n${body.replace(/^\n+/, '')}`;
    }
    return [rewriteHeading(head, { number: p.number, start: p.start, end: p.end, part: `${i + 1}/${parts.length}` }), ...body.split('\n')];
  });
  // Blank line between parts.
  const merged = sections.flatMap((s, i) => (i < sections.length - 1 && s[s.length - 1].trim() !== '' ? [...s, ''] : s));
  lines.splice(sec.start, sec.end - sec.start, ...merged);
  updateTimingTable(lines, number, parts);
  return { md: lines.join('\n'), parts: parts.map(({ number: n, start, end, duration }) => ({ number: n, start, end, duration })) };
}

// Human-readable summary of what applying a suggestion will do.
export function describeSuggestion(prop, scene) {
  const fmt = (x) => fmtLike('0:00.0', x);
  const out = [];
  if (prop.changed) out.push(`${sceneLabel(prop.number)}: ${prop.old ? `${fmt(prop.old.start)}–${fmt(prop.old.end)}` : 'no time'} → ${fmt(prop.new.start)}–${fmt(prop.new.end)} (${fmtRel(prop.new.duration)}s)`);
  const shots = shotStarts(scene?.videoPrompt || '').length;
  if (prop.changed && shots) out.push(`  re-time ${shots} SHOT window(s) and the Duration line`);
  if (prop.new.duration > clipMax() + 0.05) {
    const parts = planSplit(prop.new, shotStarts(scene?.videoPrompt || ''));
    out.push(`  split into ${parts.length} scenes (Kling max ${clipMax()}s): ${parts.map((p, i) => `${String(prop.number).replace(/[a-z]$/i, '')}${'abcdefgh'[i]} ${fmt(p.start)}–${fmt(p.end)}`).join(', ')}`);
    out.push('  SHOT beats are divided between the parts; later parts start from the last frame of the previous part (no new image)');
  }
  return out.join('\n');
}
