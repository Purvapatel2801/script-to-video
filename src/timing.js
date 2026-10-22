// Verifies scene timings against the real song: aligns each scene's lyric line to the
// word-level transcript (faster-whisper) and proposes corrected start/end/duration,
// then re-times SHOT windows inside the video prompt to the new duration.

import { formatTime, parseTime, sceneRange } from './parser.js';
import { clipMax } from './clipModels.js';

const norm = (w) => w.toLowerCase().replace(/[^a-z0-9']/g, '');
const tokens = (s) => s.split(/\s+/).map(norm).filter(Boolean);

// Finds where `needle` tokens start in `words` at or after `from`. Returns {index, score}.
function findPhrase(words, needle, from) {
  const n = Math.min(needle.length, 6);
  if (!n) return null;
  let best = null;
  for (let i = from; i < words.length; i++) {
    let hits = 0;
    for (let k = 0; k < n && i + k < words.length; k++) {
      const w = words[i + k].n;
      if (w === needle[k] || (w.length > 3 && needle[k].startsWith(w.slice(0, 4)))) hits++;
    }
    const score = hits / n;
    if (!best || score > best.score) best = { index: i, score };
    if (score === 1) break;
  }
  return best && best.score >= 0.5 ? best : null;
}

/**
 * scenes: [{id, number, timecode, duration, lyrics}]
 * transcript: {duration, words: [[text, start, end], ...]}
 * Returns [{id, number, old:{start,end,duration}, new:{start,end,duration}, method, confidence, changed}]
 */
export function proposeTimings(scenes, transcript, { tolerance = 0.3 } = {}) {
  const words = (transcript.words || []).map(([w, s, e]) => ({ n: norm(w), s, e })).filter((w) => w.n);
  const songDur = transcript.duration;
  const old = scenes.map((s) => {
    const r = sceneRange(s);
    return r ? { start: r.start, end: r.end, duration: r.end - r.start } : null;
  });

  // 1) Lyric anchors.
  let cursor = 0;
  const anchors = scenes.map((s) => {
    // Prefer the first quoted sung line ('Siren intro + "Nee-naw… Here's the fire truck!"' → the quote).
    const quoted = (s.lyrics || '').match(/["“]([^"”]{3,})["”]/);
    const needle = tokens(quoted ? quoted[1] : s.lyrics || '');
    if (!needle.length || !words.length) return null;
    const hit = findPhrase(words, needle, cursor);
    if (!hit) return null;
    cursor = hit.index + 1;
    return { start: words[hit.index].s, confidence: hit.score };
  });

  // 2) Fallback: scale the script's own timeline to the real song length.
  const scriptEnd = Math.max(0, ...old.filter(Boolean).map((o) => o.end));
  const scale = scriptEnd > 0 && songDur ? songDur / scriptEnd : 1;

  const starts = scenes.map((s, i) => {
    if (anchors[i]) return { t: anchors[i].start, method: 'lyrics', confidence: anchors[i].confidence };
    if (old[i]) return { t: old[i].start * scale, method: scale === 1 ? 'script' : 'scaled', confidence: 0.5 };
    return null;
  });
  // Fill scenes with no timing at all by spreading them between neighbours.
  for (let i = 0; i < starts.length; i++) {
    if (starts[i]) continue;
    const prev = i > 0 ? starts[i - 1].t : 0;
    let j = i + 1;
    while (j < starts.length && !starts[j]) j++;
    const next = j < starts.length ? starts[j].t : songDur;
    const gap = (next - prev) / (j - i + (i > 0 ? 1 : 0));
    for (let k = i; k < j; k++) starts[k] = { t: prev + gap * (k - i + (i > 0 ? 1 : 0)), method: 'estimated', confidence: 0.2 };
  }
  // First scene always opens the video; keep starts increasing.
  if (starts.length) starts[0].t = 0;
  for (let i = 1; i < starts.length; i++) if (starts[i].t <= starts[i - 1].t) starts[i].t = starts[i - 1].t + 1;

  return scenes.map((s, i) => {
    const start = round(starts[i].t);
    const end = round(i + 1 < scenes.length ? starts[i + 1].t : songDur || (old[i]?.end ?? start + 5));
    const n = { start, end, duration: round(end - start) };
    const o = old[i];
    const changed = !o || Math.abs(o.start - n.start) > tolerance || Math.abs(o.end - n.end) > tolerance;
    return { id: s.id, number: s.number, old: o, new: n, method: starts[i].method, confidence: starts[i].confidence, changed, tooLong: n.duration > 15 };
  });
}

const round = (x) => Math.round(x * 10) / 10;

// Re-times "SHOT n (a–b)" windows in a video prompt. Handles relative seconds (0–3s)
// and absolute song timecodes (0:21–0:24).
// One SHOT window: "(0–2.4 s, …", "(3–7s)", "(0:21–0:24)". Captures a, gap, dash, gap, b, unit; the
// window may be followed by ")" or by ", lyric/notes…".
export const SHOT_WINDOW = /\((\d+:\d{2}(?:\.\d+)?|\d+(?:\.\d+)?)(\s*s?\s*)([–—-])(\s*)(\d+:\d{2}(?:\.\d+)?|\d+(?:\.\d+)?)(\s*s?)(?=\s*[,)])/g;

export const fmtRel = (x) => `${Math.round(x * 10) / 10}`;

// Re-times "SHOT n (a–b …)" windows in a video prompt. Relative seconds scale with the new length;
// absolute song timecodes (0:21–0:24) move with the scene.
export function retimeVideoPrompt(prompt, oldRange, newRange) {
  if (!oldRange || !newRange) return prompt;
  const k = newRange.duration / (oldRange.duration || newRange.duration);
  let out = prompt.replace(SHOT_WINDOW, (all, a, g1, dash, g2, b, unit) => {
    const ta = parseTime(a); const tb = parseTime(b);
    if (ta == null || tb == null) return all;
    if (a.includes(':')) {
      return `(${formatTime(newRange.start + (ta - oldRange.start) * k)}${g1}${dash}${g2}${formatTime(newRange.start + (tb - oldRange.start) * k)}${unit}`;
    }
    return `(${fmtRel(ta * k)}${g1}${dash}${g2}${fmtRel(tb * k)}${unit || 's'}`;
  });
  out = retimeDurationLine(out, newRange.duration);
  return out;
}

// "Duration: 9s (final cut 8.7s; …)" → new generate length + final cut.
export function retimeDurationLine(text, duration) {
  const gen = Math.min(clipMax(), Math.max(3, Math.ceil(duration - 0.05)));
  return text.replace(/(Duration\s*:\s*)(\d+(?:\.\d+)?)(\s*s)/gi, `$1${gen}$3`)
    .replace(/(final cut\s*)(\d+(?:\.\d+)?)(\s*s)/gi, `$1${fmtRel(duration)}$3`);
}

export function applyTiming(scene, proposal) {
  const oldRange = proposal.old;
  const n = proposal.new;
  return {
    timecode: `${formatTime(n.start)}–${formatTime(n.end)}`,
    duration: n.duration,
    videoPrompt: retimeVideoPrompt(scene.videoPrompt, oldRange, n),
  };
}
