// Parses a video-script .md file into scenes with image + video prompts.
//
// Primary format (Little Hop Kids template):
//   ### Scene 3 — Kitchen splash — 0:21–0:29 (8s)
//   **Image Prompt:**
//   "..."
//   **Video Prompt:**
//   - Subject: ...
//   - SHOT 1 (0–3s): ...
//   - Scene negative: ...
//   - Duration: 8s.
//
// Also tolerates looser scripts: "## Scene 1: Title", "Image prompt: ..." on one line, etc.

// A scene heading: "### Scene 8A — …" or a labelled scene such as "### Intro A — Hello! — 0:00.0–0:07.5",
// "### Intro — …", "### Outro B — …", "### Bridge — …". Only blocks with an image/video prompt become scenes.
export const SCENE_LABELS = 'Intro|Outro|Bridge|Hook|Cold[ -]Open|Opening|Ending|Finale|Sign[ -]Off';
export const SCENE_TOKEN = `Scene\\s+\\d+[a-z]?|(?:${SCENE_LABELS})(?:\\s+(?:[A-Z]\\d*|\\d+[a-z]?)(?=\\s*(?:[—–:|.(-]|\\*\\*|$)))?`;
const SCENE_HEADING = new RegExp(`^#{1,6}\\s*(?:\\*\\*)?\\s*(${SCENE_TOKEN})\\b\\s*(?:[—–:\\-.|]\\s*)?(.*?)(?:\\*\\*)?\\s*$`, 'i');
// "Scene 8a" → "8A"-style number as written ("8a" kept); "intro  a" → "Intro A".
export function sceneNumberOf(token) {
  const t = String(token).trim().replace(/\s+/g, ' ');
  const m = t.match(/^Scene\s+(\d+[a-z]?)$/i);
  if (m) return m[1];
  return t.split(' ').map((w) => w.split('-').map((x) => x[0].toUpperCase() + x.slice(1).toLowerCase()).join('-')).join(' ').replace(/ ([a-z])(\d*)$/i, (a, l, d) => ` ${l.toUpperCase()}${d}`);
}
const ANY_HEADING = /^#{1,6}\s+/;
const IMAGE_LABEL = /^\s*(?:[-*]\s*)?(?:\*\*|__)?\s*(?:Image|Still|Keyframe|Seedream)\s+Prompt\s*:?\s*(?:\*\*|__)?\s*:?\s*(.*)$/i;
const VIDEO_LABEL = /^\s*(?:[-*]\s*)?(?:\*\*|__)?\s*(?:Video|Kling|Motion|Animation)\s+Prompt\s*:?\s*(?:\*\*|__)?\s*:?\s*(.*)$/i;
const OTHER_BOLD_LABEL = /^\s*(?:\*\*|__)[^*_]+:\s*(?:\*\*|__)/;
const SHARED_NEG = /negative\s+prompt/i;

// Undo Markdown escaping added by exporters (Claude Docs writes \[ \] \* &#91; etc.).
export function unescapeMarkdown(md) {
  return md.replace(/\r\n?/g, '\n')
    .replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\\([\[\]*_#`~\-.!()+{}|>&])/g, '$1');
}

export function parseScript(markdown) {
  const text = unescapeMarkdown(markdown);
  const lines = text.split('\n');

  const title = (lines.find((l) => /^#\s+/.test(l)) || '').replace(/^#\s+/, '').trim()
    || (text.match(/^Title\/Episode:\s*(.+)$/m) || [])[1]?.trim()
    || 'Untitled script';

  const sharedNegative = findSharedNegative(lines);

  // Split into scene blocks.
  const scenes = [];
  let current = null;
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const m = !inFence && line.match(SCENE_HEADING);
    if (m) {
      current = { number: sceneNumberOf(m[1]), heading: m[2].trim(), body: [] };
      scenes.push(current);
      continue;
    }
    if (current && !inFence && ANY_HEADING.test(line) && headingLevel(line) <= 2 && !SCENE_HEADING.test(line)) {
      // A top-level section after the scenes ends the last scene.
      current = null;
      continue;
    }
    if (current) current.body.push(line);
  }

  return {
    title,
    sharedNegative,
    scenes: inferStartImages(scenes
      .map((s, i) => buildScene(s, i))
      .filter((s) => s.imagePrompt || s.videoPrompt || s.startImage)),
  };
}

function headingLevel(line) {
  return (line.match(/^(#+)/) || ['', ''])[1].length;
}

function findSharedNegative(lines) {
  // Preferred: a "Shared … negative prompt" label followed directly by a fenced block.
  for (let i = 0; i < lines.length; i++) {
    if (!/shared[^\n]*negative\s+prompt/i.test(lines[i]) || /^#/.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && !lines[j].trim()) j++;
    if (/^\s*```/.test(lines[j] || '')) {
      const out = [];
      for (let k = j + 1; k < lines.length && !/^\s*```/.test(lines[k]); k++) out.push(lines[k]);
      if (out.join('').trim()) return clean(out.join(' '));
    }
  }
  for (let i = 0; i < lines.length; i++) {
    if (!SHARED_NEG.test(lines[i]) || SCENE_HEADING.test(lines[i])) continue;
    if (/scene negative/i.test(lines[i])) continue;
    // Same-line value: "Shared negative prompt: a, b, c"
    const inline = lines[i].split(/negative\s+prompt[^:]*:/i)[1];
    if (inline && inline.replace(/[*_`)\s]/g, '').length > 10) return clean(inline);
    // Otherwise the next fenced block within a few lines.
    for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
      if (/^\s*```/.test(lines[j])) {
        const out = [];
        for (let k = j + 1; k < lines.length && !/^\s*```/.test(lines[k]); k++) out.push(lines[k]);
        return clean(out.join(' '));
      }
    }
  }
  return '';
}

function buildScene(raw, index) {
  const { number, heading, body } = raw;

  let mode = null;
  const image = [];
  const video = [];
  const lyrics = [];
  let startImageText = '';
  // "Editing:" notes anywhere in the scene block (inside or after the Video Prompt): on-screen text lives here.
  const editing = [];
  let inEditing = false;
  for (const line of body) {
    const m = line.match(/(?:^|[\s.;,])(?:\*\*|__)?\s*Editing\s*(?:\*\*|__)?\s*:\s*(?:\*\*|__)?(.*)$/i);
    if (m) { editing.push(m[1].replace(/\*\*/g, '').trim()); inEditing = true; continue; }
    if (inEditing && /^(\s+|\s*[-*•]\s)/.test(line) && line.trim() && !/^\s*(?:[-*]\s*)?\**\s*(?:SHOT\s*\d+|[A-Z][A-Za-z /&()-]{1,30}:)/.test(line)) { editing.push(line.replace(/^\s*[-*•]\s*/, '').replace(/\*\*/g, '').trim()); continue; }
    inEditing = false;
  }
  for (const line of body) {
    // "**Start image:** the last clean frame of Scene 8A (no new image needed)."
    const st = line.match(/^\s*(?:[-*]\s*)?(?:\*\*|__)?\s*Start\s+(?:image|frame)\s*:?\s*(?:\*\*|__)?\s*:?\s*(.+)$/i);
    if (st) { startImageText = st[1].trim(); if (mode === 'image') mode = null; continue; }
    const ly = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?Lyrics?(?: line\(s\))?\s*:?(?:\*\*)?\s*:?\s*(.+)$/i);
    if (ly) { lyrics.push(ly[1].replace(/^["“]|["”]$/g, '').trim()); continue; }
    const im = line.match(IMAGE_LABEL);
    const vm = line.match(VIDEO_LABEL);
    if (im) { mode = 'image'; if (im[1]) image.push(im[1]); continue; }
    if (vm) { mode = 'video'; if (vm[1]) video.push(vm[1]); continue; }
    if (/^\s*(---|\*\*\*)\s*$/.test(line)) { mode = null; continue; }
    if (mode === 'image' && OTHER_BOLD_LABEL.test(line)) { mode = null; continue; }
    if (mode === 'image') image.push(line);
    else if (mode === 'video') video.push(line);
  }

  const imagePrompt = clean(stripQuotes(image.filter((l) => !/^\s*```/.test(l)).join('\n').trim()));
  const startImage = parseStartImage(startImageText, imagePrompt, number);

  // Video prompt: keep one bullet per line, pull out scene negative + duration.
  let sceneNegative = '';
  let durationFromBody = null;
  const videoLines = [];
  for (let line of video.join('\n').split('\n')) {
    line = line.replace(/^\s*[-*]\s+/, '').replace(/\*\*/g, '').trim();
    if (!line || /^```/.test(line)) continue;
    const neg = line.match(/^Scene negative[^:]*:\s*(.*)$/i);
    if (neg) { sceneNegative = clean(neg[1]); continue; }
    const dur = line.match(/^Duration\s*:\s*(\d+(?:\.\d+)?)\s*s/i);
    if (dur) { durationFromBody = parseFloat(dur[1]); continue; }
    videoLines.push(line);
  }

  const durMatch = heading.match(/\((\d+(?:\.\d+)?)\s*s(?:ec(?:onds)?)?\)/i);
  const timeMatch = heading.match(/(\d+:\d{2}(?:\.\d+)?)\s*[–—-]\s*(\d+:\d{2}(?:\.\d+)?)/);
  let duration = durationFromBody ?? (durMatch ? parseFloat(durMatch[1]) : null);
  if (duration == null && timeMatch) duration = toSeconds(timeMatch[2]) - toSeconds(timeMatch[1]);

  const name = heading
    .replace(/\((?!part \d+\/\d+\))[^)]*\)/gi, '')
    .replace(/\d+:\d{2}(?:\.\d+)?\s*[–—-]\s*\d+:\d{2}(?:\.\d+)?/g, '')
    .replace(/[—–|]+\s*$/g, '')
    .replace(/\s*[—–|-]\s*$/, '')
    .trim();

  return {
    id: `scene-${String(number).replace(/\s+/g, '-')}`,
    index,
    number,
    name: name || `Scene ${number}`,
    timecode: timeMatch ? `${timeMatch[1]}–${timeMatch[2]}` : '',
    duration: duration && duration > 0 ? duration : null,
    imagePrompt,
    videoPrompt: videoLines.join('\n'),
    sceneNegative,
    lyrics: lyrics.join(' '),
    startImage,
    editing: [...new Set(editing.filter(Boolean))].join('\n'),
  };
}

// Scenes that reuse another scene's picture instead of getting their own image:
//   "Start image: the last clean frame of Scene 8A (no new image needed)"  → { from: '8A', mode: 'lastFrame' }
//   "Start image: same image as Scene 8A" / Image Prompt "Reuse Scene 8A's image" → { from: '8A', mode: 'image' }
export function parseStartImage(startText, imagePrompt, ownNumber) {
  const lastFrame = /\b(last|final|end(?:ing)?)\s+(?:clean\s+|good\s+|still\s+)?frame\b|\bwhere\s+(?:scene\s+)?\d+[a-z]?\s+(?:ends|left off)\b/i;
  const pick = (text) => {
    // "Scene 8A", or a bare part number right after of/from/as/like ("frame of 8A", "same as 8A") —
    // capital letter only, so "3D cartoon", "2k" or "16:9" never count.
    const lab = (text || '').match(new RegExp(`\\b((?:${SCENE_LABELS})(?:\\s+(?:[A-Z]\\d*|\\d+[a-z]?))?)\\b(?!\\s*(?:section|song|music|tune))`, 'i'));
    const m = (lab && !/\bScene\s+\d/i.test(text) ? [lab[0], sceneNumberOf(lab[1])] : null)
      || (text || '').match(/\bScene\s+(\d+[a-z]?)\b/i) || (text || '').match(/\b(?:of|from|as|like)\s+(\d{1,3}[A-H])\b/);
    if (!m || m[1].toLowerCase() === String(ownNumber).toLowerCase()) return null;
    return { from: m[1], mode: lastFrame.test(text) ? 'lastFrame' : 'image', note: text.replace(/\*\*/g, '').trim() };
  };
  if (startText) return pick(startText);
  // A short image prompt that only points at another scene's picture.
  if (imagePrompt && imagePrompt.length < 300 && /\b(same|reuse|re-use|use|continue[sd]?|continuation|no new image|last (?:clean )?frame|starts? from|none|n\/a)\b/i.test(imagePrompt)) return pick(imagePrompt);
  return null;
}

// A part scene (8B, 8C …) with no image prompt and no Start image line continues from the previous part.
function inferStartImages(scenes) {
  for (let i = 0; i < scenes.length; i++) {
    const s = scenes[i];
    if (s.startImage || s.imagePrompt) continue;
    const m = String(s.number).match(/^(\d+)([b-h])$/i);
    if (!m) continue;
    const prevNum = `${m[1]}${String.fromCharCode(m[2].charCodeAt(0) - 1)}`.toLowerCase();
    const prev = scenes.find((x) => String(x.number).toLowerCase() === prevNum) || (i > 0 && String(scenes[i - 1].number).startsWith(m[1]) ? scenes[i - 1] : null);
    if (prev) s.startImage = { from: prev.number, mode: 'lastFrame', inferred: true, note: `No image prompt — continues from the last frame of Scene ${prev.number}.` };
  }
  return scenes;
}

function toSeconds(tc) {
  const [m, s] = tc.split(':');
  return parseInt(m, 10) * 60 + parseFloat(s);
}

function stripQuotes(s) {
  return s.replace(/^["“”']+/, '').replace(/["“”']+$/, '');
}

function clean(s) {
  return s.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

// Builds the text actually sent to the video model. Kling's MCP exposes no
// separate negative-prompt field, so negatives are appended as an "Avoid:" line.
// "Editing:" notes in a Video Prompt are for the final edit (cuts, transitions, overlays), not for Kling.
// Removes the Editing part: from "Editing:" to the end of that line, plus indented/bulleted lines under it.
const LABEL_LINE = /^\s*(?:[-*]\s*)?\**\s*(?:SHOT\s*\d+|[A-Z][A-Za-z /&()-]{1,30}:)/;
export function stripEditing(text) {
  const out = [];
  let skipping = false;
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/(^|[\s.;,])\**\s*Editing\s*\**\s*:/i);
    if (m) {
      const before = line.slice(0, m.index + m[1].length).trimEnd();
      if (before) out.push(before);
      skipping = true;
      continue;
    }
    // Only indented or bulleted lines continue an Editing note; any other line is prompt again.
    if (skipping && (!line.trim() || LABEL_LINE.test(line) || !/^(\s+|\s*[-*•]\s)/.test(line))) skipping = false;
    if (!skipping) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function composeVideoPrompt(scene, sharedNegative, { includeNegatives = true } = {}) {
  const parts = [stripEditing(scene.videoPrompt)];
  const negs = [sharedNegative, scene.sceneNegative].filter(Boolean).join(', ');
  if (includeNegatives && negs) parts.push(`Avoid: ${negs}.`);
  return parts.filter(Boolean).join('\n');
}

export function fileTag(scene) {
  const nn = String(scene.number).replace(/\s+/g, '').replace(/^\d+/, (d) => d.padStart(2, '0')); // 8A → 08A, Intro A → IntroA
  const slug = scene.name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .slice(0, 4)
    .map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase())
    .join('');
  return `${nn}_${slug || 'Scene'}`;
}

// ---------- extended script metadata (cast, style locks, lyrics, overlays) ----------

// Parses every markdown table into {headers, rows, line} objects.
export function parseTables(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const tables = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\|.*\|\s*$/.test(lines[i]) || !/^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) continue;
    const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.replace(/\*\*/g, '').trim());
    const headers = cells(lines[i]).map((h) => h.toLowerCase());
    const rows = [];
    let j = i + 2;
    for (; j < lines.length && /^\s*\|.*\|\s*$/.test(lines[j]); j++) rows.push(cells(lines[j]));
    // Nearest heading above the table, for context.
    let heading = '';
    for (let k = i - 1; k >= 0; k--) if (/^#{1,6}\s/.test(lines[k])) { heading = lines[k].replace(/^#+\s*/, ''); break; }
    tables.push({ headers, rows, line: i, heading });
    i = j - 1;
  }
  return tables;
}

function cleanName(raw) {
  return raw.replace(/\[|\]/g, '').replace(/\(.*?\)/g, '').split(/\s[—–-]\s|,|\//)[0].trim();
}

export function parseCast(rawMarkdown) {
  const markdown = unescapeMarkdown(rawMarkdown);
  const cast = new Map();
  const add = (name, extra = {}) => {
    name = cleanName(name);
    if (!name || name.length > 40 || /^(character|prop|none|n\/a)$/i.test(name)) return;
    const key = name.toLowerCase();
    cast.set(key, { name, ...(cast.get(key) || {}), ...extra });
  };

  for (const t of parseTables(markdown)) {
    const c0 = t.headers[0] || '';
    if (!/character|cast|prop/.test(c0) && !/cast/i.test(t.heading)) continue;
    if (!/cast|character/i.test(t.heading + c0)) continue;
    const lipIdx = t.headers.findIndex((h) => /lip/.test(h));
    for (const r of t.rows) add(r[0], { lipSync: lipIdx >= 0 ? r[lipIdx] : undefined, kind: kindOf(r.join(' ')) });
  }

  // "CHARACTER REFERENCE SHEET — Name" blocks (inside code fences in the template).
  const text = markdown.replace(/\r\n?/g, '\n');
  const re = /CHARACTER REFERENCE SHEET\s*[—–-]\s*([^\n]+)\n([\s\S]*?)(?=CHARACTER REFERENCE SHEET\s*[—–-]|\n```|\n#{1,3}\s|$)/g;
  let m;
  while ((m = re.exec(text))) {
    const name = cleanName(m[1]);
    if (/^\[/.test(m[1].trim())) continue; // unfilled template placeholder
    add(name, { description: m[2].trim().slice(0, 3000), sheetSpec: m[2].trim().slice(0, 3000), kind: kindOf(m[2]) });
  }
  // Fenced "locked descriptions": a block that opens with the name ("Milo, the cheerful…" or "Locked description: the Fire Truck, …").
  const fences = [...text.matchAll(/```[^\n]*\n([\s\S]*?)\n\s*```/g)].map((m) => m[1].trim());
  const list = [...cast.values()];
  for (const c of list) {
    const alias = shortName(c.name);
    const hit = fences.find((f) => new RegExp(`^(?:Locked description:\\s*)?(?:the\\s+)?(?:${escape(c.name)}|${escape(alias)})\\b`, 'i').test(f));
    if (hit) c.locked = hit.replace(/^Locked description:\s*/i, '').slice(0, 3000);
    if (hit && (!c.description || c.description.length < hit.length)) c.description = c.locked;
  }
  // "**Fire Truck turnaround prompt**" (or "… character sheet prompt") followed by a fenced prompt.
  for (const m of text.matchAll(/\*\*([^*\n]+?)\s+(?:turnaround|character[- ]sheet|reference[- ]sheet|sheet)\s+prompt:?\*\*:?\s*\n+```[^\n]*\n([\s\S]*?)\n\s*```/gi)) {
    const label = cleanName(m[1]).toLowerCase();
    const c = list.find((x) => x.name.toLowerCase() === label || shortName(x.name).toLowerCase() === shortName(label));
    if (c) c.sheetPrompt = m[2].trim().slice(0, 3000);
  }
  // Element names given in the script: "### Fire Truck — element: FireTruck-Sheet".
  for (const m of text.matchAll(/^#{2,6}\s+(.+?)\s+[—–-]\s+elements?\s*:\s*`?([\w.-]+)`?\s*$/gim)) {
    const key = cleanName(m[1]).toLowerCase();
    const c = list.find((x) => x.name.toLowerCase() === key || shortName(x.name).toLowerCase() === shortName(cleanName(m[1])).toLowerCase());
    if (c) c.elementName = m[2];
  }
  // Short aliases ("Coco" for "Coco the kitten", "Helicopter" for "Rescue Helicopter") when unambiguous.
  for (const c of list) {
    const aliases = new Set([c.name]);
    const short = shortName(c.name);
    if (short !== c.name) aliases.add(short);
    const words = c.name.split(/\s+/);
    const last = words[words.length - 1];
    if (words.length > 1 && last.length > 3 && /^[A-Z]/.test(last) && !list.some((o) => o !== c && o.name.split(/\s+/).includes(last))) aliases.add(last);
    c.aliases = [...aliases];
  }
  return list;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function shortName(name) {
  return name.split(/\s+the\s+/i)[0].trim();
}

function kindOf(text) {
  const type = (text.match(/Type:\s*\[?([A-Za-z-]+)/) || [])[1] || '';
  if (/human|toddler|child|kid|person/i.test(type)) return 'Characters';
  if (/animal/i.test(type)) return 'Animals';
  if (/vehicle|prop/i.test(type)) return 'Items';
  if (/\b(vehicles?|trucks?|cars?|trains?|bus|tractors?|boats?|planes?)\b/i.test(text)) return 'Items';
  if (/\b(animals?|dogs?|cats?|cows?|ducks?|bunny|rabbits?|bears?|pigs?|sheep|horses?|birds?|frogs?)\b/i.test(text)) return 'Animals';
  return 'Characters';
}

export function parseStyleLocks(markdown) {
  const md = unescapeMarkdown(markdown);
  const grab = (label) => {
    const m = md.match(new RegExp(`${label}\\s*:?\\s*\\**\\s*:?\\s*["“]([^"”]+)["”]`, 'i'));
    if (m) return m[1].trim();
    // "**Scene Style Lock** — starts every scene…" followed by a fenced block.
    const f = md.match(new RegExp(`${label}[^\\n]*\\n(?:\\s*\\n)*\\s*\`\`\`[^\\n]*\\n([\\s\\S]*?)\\n\\s*\`\`\``, 'i'));
    return f ? f[1].replace(/\\s+/g, ' ').trim() : '';
  };
  return { sceneStyleLock: grab('Scene Style Lock'), charStyleLock: grab('Character Reference Style Lock') };
}

// Lyrics per scene number from the "Final Cut Timing" table (Scene | Lyric line(s) | Measured start | ...).
export function parseLyrics(markdown) {
  const out = {};
  for (const t of parseTables(markdown)) {
    const si = t.headers.findIndex((h) => /^scene/.test(h));
    const li = t.headers.findIndex((h) => /lyric/.test(h));
    if (si < 0 || li < 0) continue;
    for (const r of t.rows) {
      const n = (r[si].match(/\d+[a-z]?/i) || [])[0];
      if (n && r[li] && !/^\[/.test(r[li])) out[n] = /^["“][^"”]*["”]$/.test(r[li]) ? r[li].slice(1, -1) : r[li];
    }
  }
  return out;
}

// Overlays from a table under an "Overlays" / "On-Screen Text" heading: Text | Start | End | Position
// On-screen text written in each scene's "Editing:" notes, e.g.
//   Editing: caption "Gobble gobble!" top (0.5–3 s); name chip "Gobbles" lower third
// A quoted phrase becomes a text overlay when the note talks about text (caption, chip, title, card, label,
// overlay, on-screen, text, word); quotes next to sound words (SFX, sound, moo…) are skipped. Times: a window
// right after the quote — "(0.5–3 s)" relative to the scene, "(1:21–1:24)" absolute, "at 2 s" — else the whole
// scene. Position: top / center / bottom / lower third, else bottom.
const TEXT_WORDS = /\b(captions?|chips?|titles?|cards?|labels?|overlays?|on[- ]screen|text|words?|subtitles?|banner|pop[- ]?up)\b/i;
const SOUND_WORDS = /\b(sfx|sound|audio|moo|beep|honk|siren|music|song|sings?|voice|whoosh|ding|clap)\b/i;
export function editingOverlays(scenes) {
  const out = [];
  for (const s of scenes) {
    if (!s.editing) continue;
    const range = sceneRange(s);
    const sceneStart = range ? range.start : null;
    const sceneEnd = range ? range.end : (sceneStart != null && s.duration ? sceneStart + s.duration : null);
    // One clause per overlay instruction: split on new lines, ";" and sentence ends (not decimals like 0.5).
    for (const note of s.editing.split(/\n|;\s*|\.\s+(?=[A-Z])/)) {
      if (!TEXT_WORDS.test(note) || (SOUND_WORDS.test(note) && !TEXT_WORDS.test(note.replace(/["“][^"”]*["”]/g, '')))) continue;
      for (const m of note.matchAll(/["“]([^"”]{1,80})["”]/g)) {
        const before = note.slice(0, m.index);
        const after = note.slice(m.index + m[0].length, m.index + m[0].length + 60);
        if (SOUND_WORDS.test(before) && !TEXT_WORDS.test(before)) continue;
        let start = null, end = null;
        const win = after.match(/^\s*[,(]?\s*(?:at\s+|from\s+)?(\d+:\d{2}(?:\.\d+)?|\d+(?:\.\d+)?)\s*s?\s*(?:[–—-]|to)\s*(\d+:\d{2}(?:\.\d+)?|\d+(?:\.\d+)?)\s*s?/i)
          || after.match(/\((\d+:\d{2}(?:\.\d+)?|\d+(?:\.\d+)?)\s*s?\s*[–—-]\s*(\d+:\d{2}(?:\.\d+)?|\d+(?:\.\d+)?)\s*s?\)/);
        if (win) {
          const a = parseTime(win[1]), b = parseTime(win[2]);
          const abs = win[1].includes(':');
          start = abs ? a : (sceneStart ?? 0) + a;
          end = abs ? b : (sceneStart ?? 0) + b;
        } else {
          const at = after.match(/^\s*[,(]?\s*at\s+(\d+(?:\.\d+)?)\s*s/i);
          if (at && sceneStart != null) { start = sceneStart + parseFloat(at[1]); end = Math.min(sceneEnd ?? start + 3, start + 3); }
        }
        if (start == null) { if (sceneStart == null) continue; start = sceneStart + 0.3; end = (sceneEnd ?? sceneStart + 3) - 0.3; }
        if (end <= start) end = start + 2;
        const posText = `${before} ${after}`.toLowerCase();
        const position = /lower[- ]?third/.test(posText) ? 'lower-third' : /\btop\b|upper/.test(posText) ? 'top' : /cent(er|re)|middle/.test(posText) ? 'center' : 'bottom';
        out.push({ type: 'text', text: m[1].trim(), start: Math.round(start * 10) / 10, end: Math.round(end * 10) / 10, position, source: 'script', scene: s.number });
      }
    }
  }
  return out;
}

const TC = String.raw`\d+:\d{2}(?:\.\d+)?`;

// "On-Screen Text" tables written as  Overlay | When (measured) | Where, e.g.
//   Title card: "Johny Johny Yes Papa" + logo | 0:18.6–0:21.6 | Top half
//   Name chip (JOHNY, PIP, MILO) | On each verse's first line: 0:27.8, 0:44.0, 1:00.0 | Top-left
//   Big "?" | Intro B question (0:10.7–0:12.2) and Scene 7 freeze-frame (~1:15.3) | Top center
// A list of words in brackets is spread over the list of times in order; a single time shows for 3 s.
// Rows about a logo with no quoted text are skipped (add the logo image by hand).
function whenOverlays(t) {
  const wi = t.headers.findIndex((h) => /when|time/.test(h));
  const oi = t.headers.findIndex((h) => /overlay|text|caption|what|chip/.test(h));
  const pi = t.headers.findIndex((h) => /where|position/.test(h));
  if (wi < 0 || oi < 0 || wi === oi) return [];
  const out = [];
  for (const r of t.rows) {
    const what = r[oi] || ''; const when = r[wi] || '';
    const quoted = [...what.matchAll(/["“]([^"”]+)["”]/g)].map((m) => m[1].trim());
    if (/logo/i.test(what) && !quoted.length) continue;
    const list = what.match(/\(([^)]+)\)/);
    const items = list ? list[1].split(/\s*,\s*/).map((x) => x.trim()).filter((x) => /[A-Z]/.test(x) && x.length <= 30) : [];
    const ranges = [...when.matchAll(new RegExp(`(${TC})\\s*[–—-]\\s*(${TC})`, 'g'))].map((m) => [parseTime(m[1]), parseTime(m[2])]);
    const singles = [...when.replace(new RegExp(`(${TC})\\s*[–—-]\\s*(${TC})`, 'g'), ' ').matchAll(new RegExp(TC, 'g'))].map((m) => parseTime(m[0]));
    const slots = [...ranges, ...singles.map((x) => [x, x + 3])].sort((a, b) => a[0] - b[0]);
    if (!slots.length) continue;
    const position = normPos(pi >= 0 ? r[pi] : '');
    if (items.length > 1 && items.length === slots.length && !quoted.length) {
      slots.forEach(([a, b], i) => out.push({ type: 'text', text: items[i], start: a, end: b, position, source: 'script' }));
    } else {
      const text = quoted[0] || items.join(' ') || what.replace(/\(.*?\)/g, '').trim();
      for (const [a, b] of slots) out.push({ type: 'text', text, start: a, end: b, position, source: 'script' });
    }
  }
  return out;
}

// Edit-only segments: parts of the song that get no new clip but are cut from other scenes, e.g. timing-table
// rows "Promise peeks | 0:14.4 | 0:18.6 | No new clip: one peek per word, from Scenes 2, 4, 6, 9",
// "Title card | 0:18.6 | 0:21.6 | Editing: title + logo over a still of Intro A", and "### Recap — 2:01.6–2:10.6
// (no new clip)" blocks that give each cut its own time ("Sugar 2:01.6–2:03.4 (Scene 2, nose boop)").
// Returns [{ start, end, source, still, label }] sorted by start.
const REF = String.raw`(?:Scene\s+(\d+[a-z]?)|((?:${SCENE_LABELS})\s+[A-Z]\d*))`;
export function parseCutaways(rawMarkdown) {
  const md = unescapeMarkdown(rawMarkdown);
  const refOf = (m) => (m[1] ? m[1] : sceneNumberOf(m[2]));
  // 1) explicit cuts inside "(no new clip)" blocks
  const explicit = [];
  const lines = md.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/^#{1,6}\s/.test(lines[i]) || !/no new clip/i.test(lines[i])) continue;
    const label = lines[i].replace(/^#+\s*/, '').split(/\s+[—–-]\s+/)[0].trim();
    let body = '';
    for (let j = i + 1; j < lines.length && !/^#{1,6}\s/.test(lines[j]); j++) body += `${lines[j]}\n`;
    for (const m of body.matchAll(new RegExp(`(${TC})\\s*[–—-]\\s*(${TC})\\s*\\(\\s*${REF}`, 'gi'))) {
      explicit.push({ start: parseTime(m[1]), end: parseTime(m[2]), source: refOf([null, m[3], m[4]]), still: false, label });
    }
    for (const m of body.matchAll(new RegExp(`from\\s+(${TC})\\s+to\\s+(${TC})[^.;\\n]*?${REF}`, 'gi'))) {
      explicit.push({ start: parseTime(m[1]), end: parseTime(m[2]), source: refOf([null, m[3], m[4]]), still: false, label });
    }
  }
  // 2) timing-table rows marked "No new clip" / "Editing"
  const out = [...explicit];
  for (const t of parseTables(md)) {
    const si = t.headers.findIndex((h) => /^start|measured start/.test(h));
    const ei = t.headers.findIndex((h) => /^end|measured end/.test(h));
    if (si < 0 || ei < 0) continue;
    for (const r of t.rows) {
      const text = r.join(' | ');
      if (!/no new clip|\bediting\s*:/i.test(text)) continue;
      const start = parseTime(r[si]); const end = parseTime(r[ei]);
      if (start == null || end == null || end <= start) continue;
      if (explicit.some((x) => x.start >= start - 0.05 && x.end <= end + 0.05)) continue; // the block already gives the cuts
      const label = r[0];
      const still = text.match(new RegExp(`still\\s+of\\s+${REF}`, 'i'));
      if (still) { out.push({ start, end, source: refOf([null, still[1], still[2]]), still: true, label }); continue; }
      const list = text.match(/Scenes?\s+((?:\d+[a-z]?)(?:\s*(?:,|and|&)\s*\d+[a-z]?)*)/i);
      const sources = list ? list[1].match(/\d+[a-z]?/g) : [];
      if (!sources.length) continue;
      const step = (end - start) / sources.length;
      sources.forEach((src, k) => out.push({ start: Math.round((start + k * step) * 100) / 100, end: Math.round((start + (k + 1) * step) * 100) / 100, source: src, still: false, label }));
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

export function parseOverlays(rawMarkdown) {
  const markdown = unescapeMarkdown(rawMarkdown);
  const out = [];
  for (const t of parseTables(markdown)) {
    if (!/overlay|on-screen text|caption/i.test(t.heading)) continue;
    if (t.headers.some((h) => /when/.test(h))) { out.push(...whenOverlays(t)); continue; }
    const ti = t.headers.findIndex((h) => /text|caption|overlay/.test(h));
    const si = t.headers.findIndex((h) => /start|in\b/.test(h));
    const ei = t.headers.findIndex((h) => /end|out\b/.test(h));
    const pi = t.headers.findIndex((h) => /position|where/.test(h));
    if (ti < 0 || si < 0 || ei < 0) continue;
    for (const r of t.rows) {
      const start = parseTime(r[si]); const end = parseTime(r[ei]);
      if (!r[ti] || start == null || end == null || /^\[/.test(r[ti])) continue;
      out.push({ type: 'text', text: r[ti].replace(/^["“]|["”]$/g, ''), start, end, position: normPos(pi >= 0 ? r[pi] : ''), source: 'script' });
    }
  }
  return out;
}

function normPos(p) {
  p = (p || '').toLowerCase();
  if (/top[- ]?left|upper[- ]?left/.test(p)) return 'top-left';
  if (/top[- ]?right|upper[- ]?right/.test(p)) return 'top-right';
  if (/top/.test(p)) return 'top';
  if (/center|middle/.test(p)) return 'center';
  if (/lower|third/.test(p)) return 'lower-third';
  return 'bottom';
}

export function parseTime(s) {
  if (s == null) return null;
  s = String(s).trim();
  let m = s.match(/^(\d+):(\d{1,2}(?:\.\d+)?)$/);
  if (m) return parseInt(m[1], 10) * 60 + parseFloat(m[2]);
  m = s.match(/^(\d+(?:\.\d+)?)\s*s?$/);
  return m ? parseFloat(m[1]) : null;
}

export function formatTime(sec) {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  const ss = (Math.round(s * 10) / 10).toFixed(s % 1 ? 1 : 0).padStart(2, '0');
  return `${m}:${ss.length === 3 ? '0' + ss : ss}`;
}

// Which cast members a scene uses (name appears in its prompts).
export function charactersInScene(scene, cast) {
  const hay = `${scene.imagePrompt}\n${scene.videoPrompt}`;
  return cast.filter((c) => (c.aliases || [c.name]).some((a) => new RegExp(`\\b${escape(a)}\\b`, 'i').test(hay)));
}

// Scene start/end in seconds from its timecode, or null.
export function sceneRange(scene) {
  const m = (scene.timecode || '').match(/(\d+:\d{2}(?:\.\d+)?)\s*[–—-]\s*(\d+:\d{2}(?:\.\d+)?)/);
  return m ? { start: parseTime(m[1]), end: parseTime(m[2]) } : null;
}
