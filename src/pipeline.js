// The production pipeline: one episode folder, 15 steps from script to final MP4.
// All state lives in <episode>/project.json so a run can be closed and resumed.

import fs from 'node:fs';
import path from 'node:path';
import {
  parseScript, parseCast, stripEditing, parseStyleLocks, parseLyrics, parseOverlays, editingOverlays, parseCutaways, charactersInScene,
  composeVideoPrompt, fileTag, sceneRange, formatTime,
} from './parser.js';
import { proposeTimings } from './timing.js';
import { retimeScene, splitScene, describeSuggestion } from './scriptEdit.js';
import { modelInfo, setClipModel, clipMax } from './clipModels.js';
import { matchElement, normalizeElement, ELEMENT_PLACEHOLDER_MODELS } from './elements.js';
import { Generator, findId, findUrls, findHiggsJobId } from './providers.js';
import { Sandbox } from './sandbox.js';
import { QualityChecker } from './qc.js';
import { technicalImageCheck } from './imageInfo.js';
import { words as textWords, typoChecks } from './overlayText.js';

export const STEPS = [
  { key: 'folder', title: 'Create video folder' },
  { key: 'script', title: 'Load script' },
  { key: 'song', title: 'Upload song (MP3)' },
  { key: 'timing', title: 'Verify song timings' },
  { key: 'scenes', title: 'Load scenes' },
  { key: 'imagePrompts', title: 'Scan image prompts' },
  { key: 'characters', title: 'Character sheets & elements' },
  { key: 'images', title: 'Generate scene images' },
  { key: 'imageQc', title: 'Image QC' },
  { key: 'imageApproval', title: 'Approve images' },
  { key: 'videoPrompts', title: 'Scan video prompts' },
  { key: 'clips', title: 'Generate clips' },
  { key: 'clipQc', title: 'Clip QC (frame by frame)' },
  { key: 'clipApproval', title: 'Approve clips' },
  { key: 'final', title: 'Assemble final video' },
  { key: 'preview', title: 'Preview & download MP4' },
];

// Every image (character sheets and scenes) is made on Higgsfield. These are the Settings defaults.
export const IMAGE_DEFAULTS = Object.freeze({ imageModel: 'gpt_image_2_5', imageVariant: 'sunburst', imageAspect: '16:9', imageResolution: '2k', imageQuality: 'high' });

// Higgsfield request params for the chosen model (each model takes different knobs).
export function imageParams(s) {
  const p = { model: s.imageModel, aspect_ratio: s.imageAspect };
  if (s.imageModel === 'gpt_image_2_5') Object.assign(p, { variant: s.imageVariant, resolution: s.imageResolution, quality: s.imageQuality });
  else if (s.imageModel === 'nano_banana_pro') p.resolution = s.imageResolution; // 1k / 2k / 4k; no variant or quality option
  else if (s.imageModel === 'seedream_v5_pro') p.resolution = s.imageResolution === '4k' ? '2k' : s.imageResolution; // tops out at 2k
  else if (s.imageModel === 'seedream_v4_5') p.quality = s.imageQuality === 'high' || s.imageQuality === 'max' || s.imageQuality === 'xhigh' ? 'high' : 'basic';
  return p;
}

export function imageLabel(s) {
  return ['Higgsfield', s.imageModel, s.imageModel === 'gpt_image_2_5' ? s.imageVariant : null, s.imageAspect, s.imageModel !== 'seedream_v4_5' ? s.imageResolution : null].filter(Boolean).join(' · ');
}

export const PIPELINE_DEFAULTS = {
  ...IMAGE_DEFAULTS,
  clipModel: 'kling-video-v3_0',
  clipResolution: '720p',
  clipAspect: '16:9', // YouTube landscape
  continuationStart: 'sourceImage', // "Start image: … Scene 8A" scenes: 'sourceImage' = 8A's own image, 'lastFrame' = last frame of the previous clip
  bindKlingElements: false, // scripts say: don't bind Kling elements for anyone already in the start frame
  multiShot: true,
  clipAudio: false,
  autoQc: true,
  qcMode: 'technical', // 'technical' = free checks only (image size/shape, clip duration/resolution/black/frozen frames); 'claude' = plus Claude's visual review
  qcMaxRetries: 2,
  autoClipQc: false,
  trimClipLeadIn: true, // final edit skips the still frames Kling holds at the start of a clip, so motion lands on the beat // clip QC runs only when you press it in Step 13
  autoRegenClips: false, // never re-roll a Kling clip (credits) without the user asking, unless this is turned on
  qcModel: 'claude-opus-5-5',
  qcEffort: 'high',
  whisperModel: 'small',
  finalWidth: 1920,
  finalHeight: 1080,
  lufs: -14,
  truePeak: -1,
};

const SUBDIRS = ['script', 'audio', 'characters', 'images', 'clips', 'qc', 'overlays', 'final'];
const KLING_URL_TTL = 20 * 3600_000; // Kling result URLs expire after 24h
const slug = (s) => s.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');
// First match of `re` in `text` that is a real mention: not negated in its own clause ("no text, no
// letters"), not a comparison ("like a friendly stop sign"), and — with `near` — in the same sentence
// as something matching `near` (e.g. a child for safety checks).
export function findRisk(text, re, { near } = {}) {
  for (const m of text.matchAll(re)) {
    const clause = text.slice(0, m.index).split(/[.,;:!?\n(]/).pop();
    if (/\b(no|not|without|never|nor|zero|avoid|avoiding|free of|instead of|nothing|none)\b/i.test(clause)) continue;
    if (/\b(like|as if|as though|resembling)\s+(an?\s+|the\s+)?[\w-]*\s*[\w-]*\s*$/i.test(clause)) continue;
    if (near) {
      const from = Math.max(text.lastIndexOf('.', m.index), text.lastIndexOf('\n', m.index), text.lastIndexOf(';', m.index)) + 1;
      const toCandidates = ['.', '\n', ';'].map((c) => text.indexOf(c, m.index)).filter((i) => i >= 0);
      const sentence = text.slice(from, toCandidates.length ? Math.min(...toCandidates) : text.length);
      if (!near.test(sentence)) continue;
    }
    return m[0];
  }
  return null;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Mouth-moving verbs in a video prompt, skipping negated or mouth-closed uses
// ("no talking", "pretends to eat with mouth closed", "mimes eating").
const MOUTH_FIX = {
  eat: 'holds the food up to show it and rubs tummy happily, mouth closed',
  drink: 'lifts the cup and gives a happy nod, mouth closed',
  sing: 'sways and claps to the beat, mouth closed in a smile',
  talk: 'points and nods to show what they mean, mouth closed',
  kiss: 'waves both hands and hugs themselves, smiling',
};
export function mouthWords(text) {
  const out = [];
  const seen = new Set();
  for (const m of text.matchAll(/\b(talks?|talking|sings?|singing|eats?|eating|drinks?|drinking|blows? a kiss)\b/gi)) {
    const start = Math.max(text.lastIndexOf('.', m.index), text.lastIndexOf('\n', m.index)) + 1;
    const endDot = text.slice(m.index).search(/[.\n]/);
    const sentence = text.slice(start, endDot < 0 ? text.length : m.index + endDot).trim();
    const before = text.slice(Math.max(start, m.index - 30), m.index);
    if (/\b(no|not|without|never|nor|stops?)\b[^.\n]{0,20}$/i.test(before)) continue;
    if (/\b(pretends?|pretending|mimes?|miming|mouth(?:s)? (?:stays? |remains? )?closed|closed[- ]mouth|no lip[- ]?sync|mouth not moving)\b/i.test(sentence)) continue;
    const word = m[0];
    const root = /kiss/i.test(word) ? 'kiss' : word.toLowerCase().replace(/s$|ing$/, '').replace(/^sing$/, 'sing');
    if (seen.has(root)) continue;
    seen.add(root);
    out.push({ word, sentence: sentence.slice(0, 160), suggestion: `“${MOUTH_FIX[root] || 'show it with body language'}” — or keep the verb and add “, mouth closed” / “pretends to …” if the mouth must not move.` });
  }
  return out;
}

// A resolution a few pixels off at the right shape (Kling follows the start image: 1276x720 for 16:9) is a
// warning, not a failure — the final edit scales every clip. Re-scores QC results accordingly.
const RES_RE = /resolution (\d+)x(\d+) vs (\d+)x(\d+)/;
function softenClipQc(qc) {
  const t = qc.tech;
  const minor = (p) => {
    const m = String(p).match(RES_RE);
    if (!m) return false;
    const [w, h, ew, eh] = m.slice(1).map(Number);
    return Math.abs(w / h - ew / eh) / (ew / eh) <= 0.04 && Math.min(w, h) >= 0.85 * Math.min(ew, eh);
  };
  const soft = (t.problems || []).filter(minor);
  if (!soft.length) return qc;
  t.problems = t.problems.filter((p) => !minor(p));
  t.notes = [...(t.notes || []), ...soft.map((p) => `${p} (right shape — scaled in the final edit)`)];
  qc.issues = (qc.issues || []).filter((i) => !(i.category === 'motion_artifact' && minor(i.description)));
  if (qc.mode === 'technical' && !t.problems.length) {
    qc.pass = true;
    qc.score = 100;
    qc.summary = 'Technical check passed (with warnings). Look through the frame sheets yourself before approving.';
  } else if (qc.mode === 'claude' && !t.problems.length && !qc.issues.some((i) => i.severity === 'major' || i.severity === 'critical') && (qc.score ?? 0) >= 70) qc.pass = true;
  return qc;
}

// Text overlays written in the script: an overlay/on-screen-text table, plus quoted text in each scene's
// "Editing:" notes. Tagged source: 'script' so a reload can replace them without touching manual ones.
function scriptOverlays(md) {
  const list = [...parseOverlays(md), ...editingOverlays(parseScript(md).scenes)];
  const seen = new Set();
  return list.filter((o) => { const k = `${o.text}|${o.start}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map((o, i) => ({ id: `ov-${Date.now()}-${i}`, ...o, source: 'script' }));
}

const mdSheet = (c) => ({ sheetPrompt: c.sheetPrompt || null, locked: c.locked || null, sheetSpec: c.sheetSpec || null, description: c.description || '' });

const sceneLabel = (n) => (/^\d/.test(String(n ?? '')) ? `Scene ${n}` : String(n ?? '?')); // "Scene 8A", "Intro A"

export class Pipeline {
  constructor({ hub, getSettings, getApiKey, log = () => {}, emit = () => {} }) {
    this.hub = hub;
    this.getSettings = () => ({ ...PIPELINE_DEFAULTS, ...getSettings() });
    this.getApiKey = getApiKey;
    this.log = log;
    this.emit = emit;
    this.sandbox = new Sandbox(hub, log);
    this.p = null;
    this.busy = new Map(); // task key -> label
  }

  // ---------- project / folder ----------
  createProject(parentDir, name) {
    const dir = path.join(parentDir, slug(name) || 'Episode');
    if (fs.existsSync(path.join(dir, 'project.json'))) return this.openProject(dir);
    for (const d of ['', ...SUBDIRS]) fs.mkdirSync(path.join(dir, d), { recursive: true });
    this.p = {
      version: 2, name, dir, createdAt: Date.now(),
      script: null, cast: [], draftScenes: [], scenes: [], song: null, timing: null,
      characters: [], overlays: [], final: null, scenesLoadedAt: null,
    };
    this.log(`Created episode folder ${dir}`);
    this.save();
    return this.p;
  }

  openProject(dir) {
    this.p = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
    this.p.dir = dir;
    for (const d of SUBDIRS) fs.mkdirSync(path.join(dir, d), { recursive: true });
    // Anything that was mid-flight when the app closed is no longer running.
    const unstick = (job) => { if (job?.status === 'running') { job.status = 'interrupted'; job.error = 'App was closed while this was running.'; } };
    for (const s of this.p.scenes) { unstick(s.image); unstick(s.clip); }
    for (const c of this.p.characters) unstick(c.sheet);
    unstick(this.p.final);
    unstick(this.p.timing);
    for (const s of this.p.scenes) if (s.clip?.qc?.tech) softenClipQc(s.clip.qc); // results saved by older versions
    this.log(`Opened ${this.p.name}`);
    this.save();
    return this.p;
  }

  save() {
    if (!this.p) return;
    fs.writeFileSync(path.join(this.p.dir, 'project.json'), JSON.stringify(this.p, null, 2));
    this.emit('project:changed', this.view());
  }

  touch() { this.emit('project:changed', this.view()); }

  view() {
    if (!this.p) return null;
    const scenes = this.p.scenes.map((s) => {
      const src = s.startImage ? this.findScene(s.startImage.from) : null;
      const root = s.startImage ? this.rootScene(s) : null;
      return { ...s, imageReady: this.imageApprovedFor(s), sourceNumber: src?.number || null,
        rootNumber: root?.number || null, sourceImage: root?.image?.file || null, startMode: s.startImage ? this.startModeFor(s) : null,
        startStale: !!(this.startModeFor(s) === 'lastFrame' && s.clip?.status === 'done' && s.startFrame && src?.clip?.file && s.startFrame.fromClip !== src.clip.file) };
    });
    const cutaways = this.p.script?.file ? this.cutaways() : [];
    const characters = this.p.characters.map((c) => ({ ...c, sheetPromptPreview: this.sheetPromptFor(c), sheetPromptFrom: c.sheetPromptOverride ? 'edited' : c.md?.locked || c.md?.sheetSpec || c.md?.sheetPrompt ? 'md' : 'name' }));
    // Per text overlay: words to look up in the spell checker (minus cast names, title, accepted words) + typo checks.
    const known = new Set([...this.p.characters.flatMap((c) => [c.name, ...(c.aliases || [])]), this.p.script?.title || '', this.p.name || '', ...(this.p.spellOk || [])]
      .flatMap((k) => textWords(k)).map((w) => w.toLowerCase()));
    const overlays = (this.p.overlays || []).map((o) => (o.type === 'image' ? o : { ...o, check: {
      words: [...new Set(textWords(o.text).filter((w) => w.length > 1 && !known.has(w.toLowerCase())))], typos: typoChecks(o.text) } }));
    return { ...this.p, scenes, characters, overlays, cutaways, busy: Object.fromEntries(this.busy), steps: this.stepStates(), bridge: this.bridge || null };
  }

  sub(...parts) { return path.join(this.p.dir, ...parts); }
  need(cond, msg) { if (!cond) throw new Error(msg); }
  scene(id) { const s = this.p.scenes.find((x) => x.id === id); this.need(s, `Unknown scene ${id}`); return s; }
  character(id) { const c = this.p.characters.find((x) => x.id === id); this.need(c, `Unknown character ${id}`); return c; }

  async task(key, label, fn) {
    if (this.busy.has(key)) throw new Error(`${label} is already running.`);
    this.busy.set(key, label);
    this.touch();
    try { return await fn(); } finally { this.busy.delete(key); this.save(); }
  }

  // Claude's visual review runs only in 'claude' QC mode with an API key; otherwise QC is technical-only (free).
  useClaude() { return this.getSettings().qcMode === 'claude' && !!this.getApiKey(); }

  gen() { return new Generator(this.hub, { pollSeconds: 6, timeoutMinutes: 25 }, this.log); }
  qc() {
    const s = this.getSettings();
    const key = this.getApiKey();
    this.need(key, 'Add your Anthropic API key in Settings to run AI QC.');
    return new QualityChecker({ apiKey: key, model: s.qcModel, effort: s.qcEffort, log: this.log });
  }

  // ---------- step states (for the stepper) ----------
  stepStates() {
    const p = this.p;
    const st = {};
    const scenes = p?.scenes || [];
    const all = (fn) => scenes.length > 0 && scenes.every(fn);
    const any = (fn) => scenes.some(fn);
    st.folder = p ? 'done' : 'ready';
    st.script = !p ? 'blocked' : p.script ? 'done' : 'ready';
    st.song = !p?.script ? 'blocked' : p.song?.url ? 'done' : 'ready';
    st.timing = !p?.song?.url ? 'blocked' : p.timing?.verifiedAt ? (p.timing.proposals?.some((x) => (x.changed || x.tooLong) && !x.applied && !x.dismissed) ? 'warn' : 'done') : 'ready';
    st.scenes = !p?.script ? 'blocked' : p.scenesLoadedAt ? 'done' : 'ready';
    const sceneGate = p?.scenesLoadedAt ? null : 'blocked';
    st.imagePrompts = sceneGate || (p.imageScanAt ? (any((s) => s.lint?.image?.some((l) => l.level === 'error')) ? 'warn' : 'done') : 'ready');
    st.characters = sceneGate || (p.characters.length && p.characters.every((c) => c.approved && c.sheet?.files?.length) ? 'done' : p.characters.some((c) => c.hfElement && !c.approved) ? 'warn' : 'ready');
    const own = (fn) => (s) => (s.startImage ? true : fn(s));
    st.images = sceneGate || (all(own((s) => s.image?.status === 'done')) ? 'done' : any((s) => s.image?.status === 'running') ? 'running' : 'ready');
    st.imageQc = sceneGate || (all(own((s) => s.image?.qc?.pass)) ? 'done' : any((s) => s.image?.qc && !s.image.qc.pass) ? 'warn' : 'ready');
    st.imageApproval = sceneGate || (all((s) => this.imageApprovedFor(s)) ? 'done' : 'ready');
    st.videoPrompts = sceneGate || (p.videoScanAt ? (any((s) => s.lint?.video?.some((l) => l.level === 'error')) ? 'warn' : 'done') : 'ready');
    st.clips = sceneGate || (all((s) => s.clip?.status === 'done') ? 'done' : any((s) => s.clip?.status === 'running') ? 'running' : 'ready');
    st.clipQc = sceneGate || (all((s) => s.clip?.qc?.pass) ? 'done' : any((s) => s.clip?.qc && !s.clip.qc.pass) ? 'warn' : 'ready');
    st.clipApproval = sceneGate || (all((s) => s.clipApproved) ? 'done' : 'ready');
    st.final = !all((s) => s.clipApproved) ? 'blocked' : p.final?.status === 'done' ? (p.final.allPassed ? 'done' : 'warn') : p.final?.status === 'running' ? 'running' : 'ready';
    st.preview = p?.final?.status !== 'done' || !p.final.file ? 'blocked' : p.final.downloads?.length ? 'done' : 'ready';
    return st;
  }

  // ---------- 2. load script ----------
  loadScript(mdFile, source = { type: 'file' }) {
    this.need(this.p, 'Create or open a video folder first.');
    const target = this.sub('script', path.basename(mdFile));
    if (path.resolve(mdFile) !== path.resolve(target)) fs.copyFileSync(mdFile, target);
    const md = fs.readFileSync(target, 'utf8');
    const parsed = parseScript(md);
    this.need(parsed.scenes.length, 'No scenes found. Scenes need headings like "### Scene 1 — Name — 0:00–0:08 (8s)" with Image/Video Prompt sections.');
    const lyrics = parseLyrics(md);
    this.p.script = { file: target, title: parsed.title, sharedNegative: parsed.sharedNegative, ...parseStyleLocks(md), loadedAt: Date.now(), source: { ...source, originalFile: mdFile } };
    if (source.type === 'claude') this.p.claudeSource = { url: source.url, tab: source.tab };
    this.p.cast = parseCast(md);
    this.p.draftScenes = parsed.scenes.map((s) => ({ ...s, lyrics: s.lyrics || lyrics[s.number] || '' }));
    if (!this.p.overlays.length) this.p.overlays = scriptOverlays(md);
    this.p.timing = null;
    this.p.scenesLoadedAt = null;
    // Seed characters from the cast (keeps existing sheets/elements by name).
    for (const c of this.p.cast) {
      if (!this.p.characters.some((x) => x.name.toLowerCase() === c.name.toLowerCase())) {
        this.p.characters.push({ id: `char-${slug(c.name).toLowerCase()}`, name: c.name, aliases: c.aliases || [c.name], elementName: c.elementName || null, kind: c.kind || 'Characters', description: c.description || '', sheet: null, elementId: null, approved: false });
      }
      const ch = this.p.characters.find((x) => x.name.toLowerCase() === c.name.toLowerCase());
      ch.md = mdSheet(c);
    }
    this.log(`Script loaded: ${parsed.scenes.length} scenes, ${this.p.cast.length} cast members, ${Object.keys(lyrics).length} lyric anchors`);
    this.save();
    return this.p;
  }

  // ---------- 3. song ----------
  async uploadSong(file) {
    this.need(this.p?.script, 'Load the script first.');
    return this.task('song', 'Uploading song', async () => {
      const target = this.sub('audio', path.basename(file));
      if (path.resolve(file) !== path.resolve(target)) fs.copyFileSync(file, target);
      this.p.song = { file: target, status: 'uploading' };
      this.touch();
      const { mediaId, url } = await this.sandbox.uploadLocal(target);
      this.p.song = { file: target, mediaId, url, uploadedAt: Date.now() };
      this.p.timing = null;
      this.log(`Song uploaded to Higgsfield storage`);
    });
  }

  // ---------- 4. verify timings ----------
  async verifyTiming() {
    this.need(this.p?.song?.url, 'Upload the song first.');
    setClipModel(this.getSettings().clipModel); // longest clip / split size follows the chosen Kling model
    return this.task('timing', 'Verifying song timings', async () => {
      this.p.timing = { status: 'running', step: 'transcribing in Higgsfield sandbox' };
      this.touch();
      const transcript = await this.sandbox.transcribe(this.p.song.url, this.getSettings().whisperModel, (step) => { this.p.timing.step = step; this.touch(); });
      fs.writeFileSync(this.sub('audio', 'transcript.json'), JSON.stringify(transcript, null, 1));
      this.p.song.duration = transcript.duration;
      this.p.song.words = transcript.words.length;
      const proposals = proposeTimings(this.p.draftScenes, transcript);
      for (const prop of proposals) {
        prop.tooLong = prop.new.duration > clipMax() + 0.05;
        prop.summary = describeSuggestion(prop, this.p.draftScenes.find((d) => d.id === prop.id));
      }
      const scriptEnd = Math.max(0, ...proposals.map((x) => x.old?.end || 0));
      this.p.timing = {
        status: 'done', verifiedAt: Date.now(), proposals, songDuration: transcript.duration, scriptEnd,
        transcriptPreview: transcript.segments.slice(0, 80),
      };
      const changed = proposals.filter((x) => x.changed).length;
      this.log(`Song is ${transcript.duration}s (script plans ${scriptEnd}s). ${changed} scene timing(s) differ.`);
    });
  }

  // Applies timing suggestions: re-times and/or splits scenes in the script .md, then re-reads it so the
  // image/video prompts everywhere in the app come from the updated file.
  applyTimings(ids) {
    this.need(this.p?.timing?.proposals, 'Run the timing verification first.');
    setClipModel(this.getSettings().clipModel);
    const file = this.p.script.file;
    let md = fs.readFileSync(file, 'utf8');
    const backup = file.replace(/\.(md|markdown|txt)$/i, '') + '.before-timing.md';
    if (!fs.existsSync(backup)) fs.writeFileSync(backup, md);
    const set = new Set(ids);
    const done = [];
    const errors = [];
    for (const prop of this.p.timing.proposals) {
      if (!set.has(prop.id) || prop.applied) continue;
      try {
        if (prop.changed) md = retimeScene(md, prop.number, prop.old, prop.new);
        if (prop.new.duration > clipMax() + 0.05) {
          const r = splitScene(md, prop.number, prop.new);
          md = r.md;
          prop.splitInto = r.parts.map((x) => x.number);
        }
        prop.applied = true;
        prop.appliedAt = Date.now();
        done.push(prop.splitInto ? `${prop.number} → ${prop.splitInto.join(' + ')}` : prop.number);
      } catch (err) { errors.push(`${sceneLabel(prop.number)}: ${err.message}`); }
    }
    fs.writeFileSync(file, md);
    // Also update the .md the person loaded from this computer (Option 1), keeping a one-time backup.
    const src = this.p.script.source;
    if (src?.type === 'file' && src.originalFile && path.resolve(src.originalFile) !== path.resolve(file) && fs.existsSync(src.originalFile)) {
      const ob = src.originalFile.replace(/\.(md|markdown|txt)$/i, '') + '.before-timing.md';
      if (!fs.existsSync(ob)) fs.copyFileSync(src.originalFile, ob);
      fs.writeFileSync(src.originalFile, md);
      this.p.script.originalUpdatedAt = Date.now();
    }
    this.p.timing.lastApply = { at: Date.now(), done, errors, backup };
    this.log(`Timing applied to ${done.length} scene(s): ${done.join(', ') || 'none'}. Script updated: ${file}${errors.length ? ` — problems: ${errors.join('; ')}` : ''}`);
    this.reparseScript({ loadScenes: false });
    if (errors.length) throw new Error(errors.join('\n'));
  }

  // Re-reads the script .md after an in-app edit, keeping song, timing, characters and generated assets.
  reparseScript({ loadScenes = true } = {}) {
    const md = fs.readFileSync(this.p.script.file, 'utf8');
    const parsed = parseScript(md);
    const lyrics = parseLyrics(md);
    this.p.script = { ...this.p.script, title: parsed.title, sharedNegative: parsed.sharedNegative, ...parseStyleLocks(md), reparsedAt: Date.now() };
    this.p.cast = parseCast(md);
    for (const c of this.p.cast) {
      const ch = this.p.characters.find((x) => x.name.toLowerCase() === c.name.toLowerCase());
      if (ch) Object.assign(ch, { aliases: c.aliases || ch.aliases, elementName: c.elementName || ch.elementName || null, md: mdSheet(c) });
    }
    this.p.draftScenes = parsed.scenes.map((s) => ({ ...s, lyrics: s.lyrics || lyrics[s.number] || '' }));
    if (this.p.scenesLoadedAt || loadScenes) this.loadScenes({ reparse: false });
    else this.save();
  }

  dismissTiming(id) {
    const prop = this.p.timing.proposals.find((x) => x.id === id);
    if (prop) prop.dismissed = true;
    this.save();
  }

  // ---------- 5. load scenes ----------
  // Re-reads the script .md first (so edits to the file and parser improvements are picked up), then
  // builds the production scene list, keeping images/clips already made for unchanged scenes.
  loadScenes({ reparse = true } = {}) {
    if (reparse && this.p?.script?.file && fs.existsSync(this.p.script.file)) {
      const r = this.reparseScript();
      if (!(this.p.overlays || []).some((o) => o.source === 'script' || o.type === 'text')) this.reloadOverlays();
      return r;
    }
    this.need(this.p?.draftScenes?.length, 'Load the script first.');
    const prev = new Map(this.p.scenes.map((s) => [s.id, s]));
    this.p.scenes = this.p.draftScenes.map((d) => {
      const old = prev.get(d.id) || {};
      const chars = charactersInScene(d, this.p.characters).map((c) => c.id);
      return {
        ...d, characters: chars,
        imagePrompt: old.imagePrompt && old.sourceImagePrompt === d.imagePrompt ? old.imagePrompt : d.imagePrompt,
        sourceImagePrompt: d.imagePrompt,
        refSceneId: old.refSceneId || null,
        image: old.image || null, imageAttempts: old.imageAttempts || [], imageApproved: old.imageApproved || false,
        clip: old.clip || null, clipAttempts: old.clipAttempts || [], clipApproved: old.clipApproved || false,
        lint: old.lint || {},
      };
    });
    this.p.scenesLoadedAt = Date.now();
    this.log(`Loaded ${this.p.scenes.length} scenes`);
    this.save();
  }

  updateScene(id, patch) {
    const s = this.scene(id);
    for (const k of ['imagePrompt', 'videoPrompt', 'duration', 'refSceneId', 'characters', 'timecode', 'lintIgnore']) if (k in patch) s[k] = patch[k];
    if ('lintIgnore' in patch && s.lint?.video) for (const l of s.lint.video) l.ignored = !!l.id && (s.lintIgnore || []).includes(l.id);
    this.save();
    return s;
  }

  // ---------- 6. scan image prompts ----------
  scanImagePrompts() {
    const lock = this.p.script?.sceneStyleLock || '';
    for (const s of this.p.scenes) {
      const t = s.imagePrompt || '';
      const L = [];
      if (s.startImage) {
        const src = this.findScene(s.startImage.from);
        s.lint = { ...s.lint, image: src
          ? [{ level: 'info', msg: `No own image: starts from ${this.startModeFor(s) === 'lastFrame' ? `the last frame of ${sceneLabel(src.number)}'s clip` : `${sceneLabel(this.rootScene(s)?.number || src.number)}'s image`}.` }]
          : [{ level: 'error', msg: `Start image points to ${sceneLabel(s.startImage.from)}, which is not in the script.` }] };
        continue;
      }
      if (!t.trim()) L.push({ level: 'error', msg: 'Image prompt is empty.' });
      if (lock && !t.includes(lock.slice(0, 50))) L.push({ level: 'warn', msg: 'Scene Style Lock wording is missing or changed.' });
      if (!/16:9/.test(t)) L.push({ level: 'warn', msg: 'Does not state "Full 16:9 frame".' });
      if (!/(close[- ]?up|medium|wide|establishing|shot|eye[- ]level|low angle|high angle|overhead|bird'?s[- ]eye|framing|over[- ]the[- ]shoulder)/i.test(t)) L.push({ level: 'warn', msg: 'No camera framing stated.' });
      const textRisk = findRisk(t, /\b(signs?|labels?|letters?|text|logos?|posters?|banners?|writing|written|captions?|book covers?|newspapers?|alphabet|numbers?|badges?)\b/gi);
      if (textRisk) L.push({ level: 'error', msg: `"${textRisk}" may make the model render text — use plain/blank props, or write "no ${textRisk}".` });
      const mouth = findRisk(t, /\b(open mouth|talking|singing|eating|drinking|blowing a kiss|teeth|laughing out loud)\b/gi);
      if (mouth) L.push({ level: 'warn', msg: `"${mouth}" conflicts with the closed-mouth rule.` });
      {
        const kids = this.p.characters.filter((c) => c.kind === 'Characters').flatMap((c) => c.aliases || [c.name]).map(escapeRe);
        // "Milo's knee" is a size comparison, not Milo being there.
        const childWords = new RegExp(`\\b(toddlers?|child|children|kids?|bab(?:y|ies)|boys?|girls?${kids.length ? `|${kids.join('|')}` : ''})\\b(?!['’]s\\b)`, 'i');
        const hazard = findRisk(t, /\b(?:(?:hot\s+)?stove|oven|burners?|hob|top of (?:the )?(?:stairs|steps|staircase|slide|ladder)|edge of (?:the )?(?:table|counter|bed|pool|cliff|stage|dock|bridge|roof|balcony|platform|pond|lake|river)|(?:on|in|across|crossing) the (?:road|street|crosswalk)|in the (?:water|pool|lake|river))\b/gi, { near: childWords });
        if (hazard) L.push({ level: 'warn', msg: `Toddler safety: "${hazard}" — keep children an arm's length away (stool, sidewalk, grass), burners off.` });
      }
      const limit = 8000;
      if (t.length > limit) L.push({ level: 'warn', msg: `Prompt is ${t.length} characters; the image model may truncate after ~${limit}.` });
      s.characters = charactersInScene(s, this.p.characters).map((c) => c.id);
      if (!s.characters.length) L.push({ level: 'info', msg: 'No cast member detected in this scene.' });
      s.lint = { ...s.lint, image: L };
    }
    this.p.imageScanAt = Date.now();
    this.save();
  }

  // ---------- 7. characters ----------
  addCharacter(name) {
    this.need(name?.trim(), 'Name is required.');
    const id = `char-${slug(name).toLowerCase()}-${Date.now() % 10000}`;
    this.p.characters.push({ id, name: name.trim(), kind: 'Characters', description: '', sheet: null, elementId: null, approved: false });
    this.save();
  }

  updateCharacter(id, patch) {
    const c = this.character(id);
    for (const k of ['name', 'description', 'kind', 'elementId', 'sheetPromptOverride']) if (k in patch) c[k] = patch[k] || (k === 'sheetPromptOverride' ? null : patch[k]);
    if ('elementId' in patch) this.bindElements();
    this.save();
  }

  // Looks for existing sheets in characters/ and existing Kling elements with the same name.
  // Whole Higgsfield Elements library (newest first), completed elements only.
  async listHiggsElements() {
    const all = [];
    let cursor;
    for (let page = 0; page < 20; page++) {
      const res = await this.hub.call('higgsfield', 'manage_reference_elements', { action: 'list', size: 100, ...(cursor != null ? { cursor } : {}) });
      const items = res.items || res.elements || [];
      all.push(...items.map(normalizeElement));
      if (!items.length || res.next_cursor == null || res.next_cursor === cursor) break;
      cursor = res.next_cursor;
    }
    return all.filter((e) => e.status === 'completed');
  }

  // Scans the characters folder and the Higgsfield Elements library. Script-named and exact-name elements are
  // used straight away; loose matches (e.g. Milo → Milo-Diwali-Sheet) are only suggested until approved.
  async scanCharacters() {
    return this.task('characters:scan', 'Scanning characters', async () => {
      const files = fs.readdirSync(this.sub('characters')).filter((f) => /\.(png|jpe?g)$/i.test(f) && !/_hf-element[\w.-]*\.png$/i.test(f));
      let elements = [];
      try {
        elements = await this.listHiggsElements();
        this.p.hfElements = elements.map(({ id, name, category, preview, cover, description, medias }) => ({ id, name, category, preview, cover, description, medias }));
        this.log(`Higgsfield Elements library: ${elements.length} completed element(s)`);
      } catch (err) { this.log(`Higgsfield Elements library unavailable: ${err.message}`); }
      for (const c of this.p.characters) {
        this.refreshMdSheet(c);
        const r = elements.length ? matchElement(c, elements) : { best: null, candidates: [] };
        c.hfCandidates = r.candidates.slice(0, 8);
        if (r.best && (!c.hfElement || c.hfMatch === 'suggested') && c.sheet?.source !== 'generated') {
          await this.useHiggsElement(c, r.best, r.how);
          continue;
        }
        const mine = files.filter((f) => f.toLowerCase().startsWith(slug(c.name).toLowerCase())).sort();
        if (mine.length && !c.sheet?.files?.length) {
          c.sheet = { status: 'done', source: 'folder', files: mine.map((f) => this.sub('characters', f)), at: Date.now() };
          this.log(`${c.name}: found ${mine.length} sheet image(s) in the characters folder`);
        }
      }
      this.bindElements();
    });
  }

  // Binds a Higgsfield element to a character and downloads its full-size picture as the sheet.
  async useHiggsElement(c, el, how = 'picked') {
    // One file per element, so switching elements never shows a cached picture of the previous one.
    const file = this.sub('characters', `${slug(c.name)}_hf-element-${String(el.name || el.id).replace(/[^\w-]+/g, '_')}.png`);
    try { await this.download(el.cover, file); } catch { await this.download(el.preview, file); }
    c.hfElement = { id: el.id, name: el.name, description: el.description || '', mediaIds: el.medias.map((m) => m.id), cover: el.cover, preview: el.preview };
    c.hfMatch = how;
    c.sheet = { status: 'done', source: 'hf-element', files: [file], hfJobIds: el.medias.map((m) => m.id), at: Date.now() };
    // Elements named by the script or matching exactly are already-approved designs; suggestions need a human OK.
    // Elements picked by hand show their image first and are approved with "Use this element".
    c.approved = how === 'script' || how === 'exact';
    this.log(`${c.name}: Higgsfield element ${el.name}${c.approved ? '' : ' — click "Use this element" to confirm'}`);
  }

  async pickHiggsElement(id, elementId) {
    const c = this.character(id);
    return this.task(`char:${id}`, `Element for ${c.name}`, async () => {
      if (!elementId) {
        Object.assign(c, { hfElement: null, hfMatch: null, approved: false });
        if (c.sheet?.source === 'hf-element') c.sheet = null;
        return;
      }
      let el = null;
      try {
        const res = await this.hub.call('higgsfield', 'manage_reference_elements', { action: 'get', element_id: elementId });
        el = normalizeElement(res.items?.[0] || res.element || res);
      } catch (err) { this.log(`Higgsfield element lookup failed (${err.message}); using the scanned copy`); }
      if (!el?.cover) {
        const cached = (this.p.hfElements || []).find((e) => e.id === elementId);
        if (cached?.medias?.length) el = normalizeElement({ ...cached, status: 'completed' });
      }
      this.need(el?.cover, 'That Higgsfield element has no image.');
      await this.useHiggsElement(c, el, 'selected');
    });
  }

  // Saves an approved generated/folder sheet to the Higgsfield Elements library.
  async saveHiggsElement(id) {
    const c = this.character(id);
    this.need(c.approved && c.sheet?.files?.length, `Approve ${c.name}'s sheet first.`);
    return this.task(`char:${id}`, `Higgsfield element for ${c.name}`, async () => {
      const medias = [];
      if (c.sheet.hfJobIds?.length && c.sheet.urls?.length) {
        c.sheet.hfJobIds.slice(0, 2).forEach((jid, i) => medias.push({ id: jid, url: c.sheet.urls[i], type: 'image_job' }));
      } else {
        for (const f of c.sheet.files.slice(0, 2)) { const up = await this.sandbox.uploadLocal(f); medias.push({ id: up.mediaId, url: up.url, type: 'media_input' }); }
      }
      const category = c.kind === 'Items' ? 'prop' : c.kind === 'Scenes' ? 'environment' : 'character';
      const res = await this.hub.call('higgsfield', 'manage_reference_elements', {
        action: 'create', name: (c.elementName || `${slug(c.name).replace(/_/g, '-')}-Sheet`).slice(0, 32), category,
        description: `${this.p.name} — ${c.name}${c.description ? `: ${c.description.replace(/\s+/g, ' ').slice(0, 300)}` : ''}`, medias,
      });
      const el = normalizeElement(res.element || res);
      this.need(el.id, `Higgsfield did not return an element: ${JSON.stringify(res).slice(0, 200)}`);
      c.hfElement = { id: el.id, name: el.name, mediaIds: medias.map((m) => m.id), cover: el.cover, preview: el.preview };
      c.hfMatch = 'saved';
      this.log(`${c.name}: saved to Higgsfield Elements as ${el.name}`);
    });
  }

  async createSheet(id) {
    const c = this.character(id);
    return this.task(`char:${id}`, `Character sheet for ${c.name}`, async () => {
      c.sheet = { status: 'running', source: 'generated', at: Date.now() };
      c.approved = false;
      this.touch();
      try {
        this.refreshMdSheet(c);
        const prompt = this.sheetPromptFor(c);
        this.log(`${c.name}: sheet prompt ${c.sheetPromptOverride ? '(edited)' : c.md?.locked || c.md?.sheetSpec ? 'from the .md' : '(no .md description found — built from the name)'}`);
        const cover = await this.higgsImage({ prompt });
        const coverFile = await this.download(cover.url, this.sub('characters', `${slug(c.name)}_sheet.png`));
        // Second view (Kling elements need a cover plus 1–3 extra images).
        const close = await this.higgsImage({
          prompt: `Close-up of the exact same character shown in the reference image (${c.name}), front view, head and shoulders centered, same design, same colors, closed-mouth smile, plain light background, no text.`,
          refs: [{ hfJobId: cover.jobId }],
        });
        const closeFile = await this.download(close.url, this.sub('characters', `${slug(c.name)}_closeup.png`));
        c.sheet = { status: 'done', took: Math.round((Date.now() - (c.sheet.at || Date.now())) / 1000), source: 'generated', provider: 'higgsfield', files: [coverFile, closeFile], hfJobIds: [cover.jobId, close.jobId], urls: [cover.url, close.url], at: Date.now(), prompt };
        c.hfElement = null;
        c.hfMatch = null;
        c.elementId = null; // new design → new element
        this.log(`${c.name}: character sheet ready — review and approve it`);
      } catch (err) {
        c.sheet = { ...c.sheet, status: 'error', error: err.message };
        throw err;
      }
    });
  }

  approveCharacter(id, approved = true) {
    const c = this.character(id);
    this.need(!approved || c.sheet?.files?.length, 'Generate or add a sheet first.');
    c.approved = approved;
    if (approved && c.hfElement && (c.hfMatch === 'selected' || c.hfMatch === 'suggested')) c.hfMatch = 'picked';
    this.save();
  }

  // Re-reads this character's sheet blocks from the current .md.
  refreshMdSheet(c) {
    try {
      const md = fs.readFileSync(this.p.script.file, 'utf8');
      const hit = parseCast(md).find((x) => x.name.toLowerCase() === c.name.toLowerCase());
      if (hit) c.md = mdSheet(hit);
    } catch { /* keep the stored copy */ }
  }

  // Character sheet prompt built from the .md: turnaround/style prompt + locked description + the
  // CHARACTER REFERENCE SHEET block. An edited prompt in the app wins.
  sheetPromptFor(c) {
    if (c.sheetPromptOverride) return c.sheetPromptOverride;
    const md = c.md || {};
    const flat = (t) => String(t || '').replace(/\s*\n\s*/g, ' ').trim();
    const style = flat(md.sheetPrompt || this.p.script?.charStyleLock || this.p.script?.sceneStyleLock || 'Bright pastel 3D cartoon style for toddlers, soft lighting, clean shapes, character reference turnaround sheet on a solid light-colored background');
    const subject = flat(md.locked || c.description || md.description) || c.name;
    const layout = md.sheetSpec
      ? `Sheet layout and details: ${flat(md.sheetSpec)}`
      : 'Plain light background, same lighting and scale: full-body turnaround front, three-quarter, side and back views in one row, plus a row of head close-ups with toddler-safe expressions (happy, curious, calm, proud). Closed-mouth smiles.';
    return `${style.replace(/[.\s]+$/, '')}. Character reference sheet of ${c.name}: ${subject.replace(/[.\s]+$/, '')}. ${layout} No text, no labels, no letters, no watermark.`;
  }

  async createElement(id) {
    const c = this.character(id);
    this.need(c.approved, `Approve ${c.name}'s sheet before creating the element.`);
    return this.task(`char:${id}`, `Kling element for ${c.name}`, async () => {
      const gen = this.gen();
      const fresh = c.sheet.klingUrls && Date.now() - c.sheet.at < KLING_URL_TTL;
      const urls = fresh ? c.sheet.klingUrls : [];
      if (!fresh) for (const f of c.sheet.files.slice(0, 4)) urls.push(await gen.klingUploadFile(f));
      this.need(urls.length >= 2, `${c.name} needs at least 2 reference images (sheet + one more view). Add another image to the characters folder named "${slug(c.name)}_2.png" and rescan.`);
      const res = await this.hub.call('kling', 'element_create', {
        name: c.name,
        description: (c.description || `${c.name}, recurring character`).replace(/\s+/g, ' ').slice(0, 400),
        tags: [c.kind || 'Characters'],
        resource: { cover: urls[0], secondary: urls.slice(1, 4).map((url, i) => ({ name: `view_${i + 1}`, inputType: 'URL', url })) },
      });
      const eid = findId(res, /^(element_?id|id)$/i);
      this.need(eid, `Kling did not return an element id: ${JSON.stringify(res).slice(0, 200)}`);
      c.elementId = String(eid);
      c.elementSource = 'created';
      this.bindElements();
      this.log(`${c.name}: Kling element ${eid} created and bound to scenes`);
    });
  }

  // Cover image URL of an existing Kling element (used as the image reference for reused elements).
  async elementCover(elementId) {
    const res = await this.hub.call('kling', 'element_get', { id: elementId });
    const url = findId(res, /^cover$/i) || findUrls(res).find((u) => /\.(png|jpe?g|webp)(\?|$)/i.test(u.url))?.url;
    this.need(url, `Kling element ${elementId} has no cover image.`);
    return url;
  }

  // Saves each scene's element ids from its characters.
  bindElements() {
    for (const s of this.p.scenes) {
      s.elements = (s.characters || []).map((cid) => this.p.characters.find((c) => c.id === cid))
        .filter((c) => c?.elementId).map((c) => ({ id: c.elementId, name: c.name, aliases: c.aliases || [c.name], charId: c.id }));
    }
  }

  // ---------- 8. images ----------
  withElementRefs(text, elements) {
    let out = text;
    for (const e of elements) {
      const names = [...(e.aliases || [e.name])].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
      out = out.replace(new RegExp(`\\b(?:${names})\\b`, 'gi'), `<<<${e.id}>>>`);
    }
    return out;
  }

  async klingUrlFor(asset) {
    if (asset.provider === 'kling' && asset.url && Date.now() - (asset.at || 0) < KLING_URL_TTL) return asset.url;
    if (asset.klingUpload && Date.now() - asset.klingUpload.at < KLING_URL_TTL) return asset.klingUpload.url;
    const url = await this.gen().klingUploadFile(asset.file);
    asset.klingUpload = { url, at: Date.now() };
    return url;
  }

  // Higgsfield image generation with the image settings. refs: [{hfJobId} | {hfMediaId} | {file}]
  async higgsImage({ prompt, refs = [], onProgress = () => {} }) {
    const params = { ...imageParams(this.getSettings()), prompt, use_unlim: false };
    const medias = [];
    for (const r of refs.slice(0, 8)) medias.push({ value: await this.higgsRef(r), role: 'image_references' });
    if (medias.length) params.medias = medias;
    const res = await this.hub.call('higgsfield', 'generate_image', { params, context: 'Generate a consistent character/scene image for a scripted kids video.' });
    if (res?.recovery_tool || res?.unlim_choice) throw new Error(`Higgsfield needs a decision: ${JSON.stringify(res).slice(0, 300)}`);
    const jobId = findHiggsJobId(res);
    this.need(jobId, `Higgsfield returned no job id: ${JSON.stringify(res).slice(0, 200)}`);
    const url = await this.gen().higgsWait(jobId, 'image', onProgress);
    return { url, jobId };
  }

  // Start frame for a Higgsfield video model: the scene image's own Higgsfield job, a last-frame upload, or a fresh upload.
  async higgsStartRef(asset) {
    if (asset.provider === 'higgsfield' && asset.jobId) return asset.jobId;
    return this.higgsRef(asset);
  }

  // A Higgsfield medias value for an asset: its own job id, a cached media id, or a fresh upload.
  async higgsRef(asset) {
    if (asset.hfJobId) return asset.hfJobId;
    if (asset.hfMediaId) return asset.hfMediaId;
    const { mediaId } = await this.sandbox.uploadLocal(asset.file);
    asset.hfMediaId = mediaId;
    return mediaId;
  }

  // ---------- batch queue (Generate all) ----------
  // Marks scenes as waiting for a free slot; skips ones already running or queued. Returns the ids to run.
  enqueue(kind, ids) {
    const out = [];
    for (const id of ids) {
      const s = this.p.scenes.find((x) => x.id === id);
      if (!s || s[`${kind}Queued`] || s[kind]?.status === 'running' || this.busy.has(`${kind}:${id}`)) continue;
      s[`${kind}Queued`] = { at: Date.now() };
      out.push(id);
    }
    this.renumberQueue(kind);
    return out;
  }

  // Returns false when the scene no longer needs it (made by hand meanwhile, or running) — never pay twice.
  dequeue(kind, id) {
    const s = this.p.scenes.find((x) => x.id === id);
    if (s) delete s[`${kind}Queued`];
    this.renumberQueue(kind);
    return !!s && s[kind]?.status !== 'done' && s[kind]?.status !== 'running' && !this.busy.has(`${kind}:${id}`);
  }

  clearQueue(kind) {
    for (const s of this.p.scenes) delete s[`${kind}Queued`];
    this.touch();
  }

  renumberQueue(kind) {
    this.p.scenes.filter((s) => s[`${kind}Queued`]).sort((a, b) => a[`${kind}Queued`].at - b[`${kind}Queued`].at)
      .forEach((s, i) => { s[`${kind}Queued`].pos = i + 1; });
    this.touch();
  }

  // ---------- scenes that reuse another scene's picture (Start image: …) ----------
  findScene(number) {
    return this.p.scenes.find((x) => String(x.number).toLowerCase() === String(number).toLowerCase()) || null;
  }

  sourceScene(s) {
    if (!s.startImage) return null;
    const src = this.findScene(s.startImage.from);
    this.need(src, `${sceneLabel(s.number)} starts from ${sceneLabel(s.startImage.from)}, which is not in the script.`);
    this.need(!src.startImage || src.startImage.from.toLowerCase() !== String(s.number).toLowerCase(), `Scenes ${s.number} and ${src.number} point at each other.`);
    return src;
  }

  // The scene whose own image a chain of reusing scenes leads back to (8C → 8B → 8A gives 8A).
  rootScene(s) {
    const seen = new Set();
    let cur = s;
    while (cur?.startImage && !seen.has(cur.id)) { seen.add(cur.id); cur = this.findScene(cur.startImage.from); }
    return cur && !cur.startImage ? cur : null;
  }

  // 'sourceImage' (default): reuse the root scene's image as-is. 'lastFrame': only when the setting asks for it
  // and the script says "last frame".
  startModeFor(s) {
    if (!s?.startImage) return null;
    return s.startImage.mode === 'lastFrame' && this.getSettings().continuationStart === 'lastFrame' ? 'lastFrame' : 'sourceImage';
  }

  // A reusing scene's image is approved when its source scene's image is.
  imageApprovedFor(s, seen = new Set()) {
    if (!s.startImage) return !!s.imageApproved;
    const src = this.findScene(s.startImage.from);
    if (!src || seen.has(src.id)) return false;
    seen.add(s.id);
    return this.imageApprovedFor(src, seen);
  }

  async waitForTask(key, timeoutMs = 30 * 60_000) {
    const until = Date.now() + timeoutMs;
    while (this.busy.has(key) && Date.now() < until) await new Promise((r) => setTimeout(r, 2000));
  }

  // First frame for a clip: the scene's own image, the source scene's image, or the last frame of the
  // source scene's clip (waits for that clip if it is being made; falls back to the source image).
  async startFrameFor(s) {
    if (!s.startImage) return { asset: s.image, label: `${sceneLabel(s.number)} image` };
    const src = this.sourceScene(s);
    if (this.startModeFor(s) === 'sourceImage') {
      // Same asset object as the root scene's image, so the same uploaded image (and URL) is reused for every clip.
      const root = this.rootScene(s);
      this.need(root, `${sceneLabel(s.number)}: its Start image chain never reaches a scene with its own image.`);
      this.need(root.image?.file, `${sceneLabel(root.number)} has no image yet.`);
      return { asset: root.image, label: `${sceneLabel(root.number)}'s image` };
    }
    if (this.busy.has(`clip:${src.id}`)) {
      s.clip.detail = `waiting for ${sceneLabel(src.number)}'s clip`;
      this.touch();
      await this.waitForTask(`clip:${src.id}`);
    }
    if (src.clip?.status === 'done' && src.clip.file) {
      if (s.startFrame?.fromClip !== src.clip.file || !fs.existsSync(s.startFrame.file)) {
        s.clip.detail = `taking the last frame of ${sceneLabel(src.number)}'s clip`;
        this.touch();
        const { url, mediaId } = await this.sandbox.lastFrame(await this.clipHfUrl(src));
        const file = await this.download(url, this.sub('images', `${fileTag(s)}_start_from_${fileTag(src)}_lastframe.png`));
        s.startFrame = { file, fromClip: src.clip.file, provider: 'local', hfMediaId: mediaId, at: Date.now() };
      }
      return { asset: s.startFrame, label: `last frame of ${sceneLabel(src.number)}'s clip` };
    }
    this.log(`${sceneLabel(s.number)}: ${sceneLabel(src.number)} has no clip yet — starting from ${sceneLabel(src.number)}'s image instead of its last frame`);
    const srcImg = src.startImage ? (await this.startFrameFor(src)).asset : src.image;
    this.need(srcImg?.file, `${sceneLabel(src.number)} has no image yet.`);
    return { asset: srcImg, label: `${sceneLabel(src.number)} image` };
  }

  async generateImage(id, { prompt, auto = true } = {}) {
    const s = this.scene(id);
    this.need(!s.startImage, `${sceneLabel(s.number)} has no image of its own — it starts from ${sceneLabel(s.startImage?.from)}${s.startImage?.mode === 'lastFrame' ? "'s last clip frame" : "'s image"}.`);
    const settings = this.getSettings();
    return this.task(`image:${id}`, `Image for scene ${s.number}`, async () => {
      const usePrompt = prompt || s.imagePrompt;
      const n = (s.imageAttempts?.length || 0) + 1;
      s.image = { status: 'running', provider: 'higgsfield', model: imageLabel(settings), at: Date.now(), attempt: n };
      s.imageApproved = false;
      this.touch();
      try {
        // Character sheets (+ the set reference scene) go in as image references; names are spelled out in the prompt.
        const sceneChars = (s.characters || []).map((cid) => this.p.characters.find((c) => c.id === cid)).filter((c) => c?.approved && c.sheet?.files?.[0]);
        // Models that understand <<<element_id>>> get the Higgsfield element in the prompt; others get its picture as a reference.
        const viaPlaceholder = ELEMENT_PLACEHOLDER_MODELS.has(settings.imageModel) ? sceneChars.filter((c) => c.hfElement) : [];
        const chars = sceneChars.filter((c) => !viaPlaceholder.includes(c));
        const refs = chars.map((c) => (c.sheet.hfJobIds?.[0] ? { hfJobId: c.sheet.hfJobIds[0] } : c.sheet.hfRef ||= { file: c.sheet.files[0] }));
        const refScene = s.refSceneId ? this.scene(s.refSceneId).image : null;
        if (refScene?.file) refs.push(refScene.jobId ? { hfJobId: refScene.jobId } : refScene);
        const guide = [
          ...chars.map((c, i) => `Reference image ${i + 1} is the character sheet for ${c.name} — draw ${c.name} exactly like it (face, proportions, outfit, colors).`),
          refScene?.file ? `Reference image ${chars.length + 1} is the approved image of this same set — keep its layout, colors and lighting.` : '',
          refs.length ? 'Do not copy the reference sheets\' layout or background; compose a new full scene.' : '',
        ].filter(Boolean).join(' ');
        const scenePrompt = viaPlaceholder.length ? this.withElementRefs(usePrompt, viaPlaceholder.map((c) => ({ id: c.hfElement.id, name: c.name, aliases: c.aliases }))) : usePrompt;
        const { url, jobId } = await this.higgsImage({ prompt: guide ? `${guide}\n\n${scenePrompt}` : scenePrompt, refs, onProgress: (pr) => { s.image.detail = pr.detail; this.touch(); } });
        const file = await this.download(url, this.sub('images', `${fileTag(s)}_v${n}.png`));
        s.image = { ...s.image, status: 'done', took: Math.round((Date.now() - (s.image.at || Date.now())) / 1000), url, file, jobId, prompt: usePrompt, at: Date.now() };
        s.imageAttempts = [...(s.imageAttempts || []), { n, file, url, jobId, provider: 'higgsfield', prompt: usePrompt, at: Date.now() }];
        this.log(`${sceneLabel(s.number)}: image v${n} ready (${s.image.model})`);
      } catch (err) {
        s.image = { ...s.image, status: 'error', error: err.message };
        this.log(`${sceneLabel(s.number)}: image failed — ${err.message}`);
        return;
      }
      if (auto && settings.autoQc) await this.#imageQcAndFix(s);
    });
  }

  // ---------- 9. image QC ----------
  // manual = the person pressed "Auto-fix" / "Regenerate with fix": use the failed result on screen (no re-check)
  // and always regenerate. Automatic runs only re-roll on a Claude verdict, within the retry limit.
  async #imageQcAndFix(s, { manual = false } = {}) {
    const settings = this.getSettings();
    const verdict = manual && s.image.qc && !s.image.qc.pass ? s.image.qc : await this.#runImageQc(s);
    if (verdict.pass || (verdict.refused && !manual)) return;
    if (!manual) {
      if (s.image.qc?.mode !== 'claude') { this.log(`${sceneLabel(s.number)}: image technical check flagged "${verdict.summary}" — not regenerating automatically; review it in Step 9/10`); return; }
      const tries = (s.imageAttempts || []).length;
      if (tries > settings.qcMaxRetries) { this.log(`${sceneLabel(s.number)}: image still failing QC after ${tries} attempts — needs human review`); return; }
    }
    this.log(`${sceneLabel(s.number)}: QC failed (${verdict.summary}) — regenerating ${verdict.fix_prompt ? 'with the corrected prompt' : 'with the current Image Prompt'}`);
    this.busy.delete(`image:${s.id}`);
    await this.generateImage(s.id, { prompt: verdict.fix_prompt || s.imagePrompt, auto: true });
  }

  async #runImageQc(s) {
    s.image.qcStatus = 'running';
    this.touch();
    try {
      const settings = this.getSettings();
      const tech = technicalImageCheck(s.image.file, { aspect: settings.imageAspect, resolution: settings.imageResolution });
      const chars = (s.characters || []).map((cid) => this.p.characters.find((c) => c.id === cid)).filter((c) => c?.sheet?.files?.[0])
        .map((c) => ({ name: c.name, file: c.sheet.files[0] }));
      const verdict = !this.useClaude() ? tech : await this.qc().checkImage({ scene: { ...s, imagePrompt: s.image.prompt || s.imagePrompt }, image: { file: s.image.file }, characters: chars });
      if (verdict !== tech && !tech.pass) { verdict.pass = false; verdict.issues = [...tech.issues, ...(verdict.issues || [])]; }
      s.image.qc = { ...verdict, mode: verdict === tech ? 'technical' : 'claude', at: Date.now() };
      s.image.qcStatus = verdict.pass ? 'pass' : 'fail';
      fs.writeFileSync(this.sub('qc', `${fileTag(s)}_image_v${s.image.attempt}.json`), JSON.stringify(verdict, null, 2));
      return verdict;
    } catch (err) {
      s.image.qcStatus = 'error';
      s.image.qcError = err.message;
      this.log(`${sceneLabel(s.number)}: image QC error — ${err.message}`);
      return { pass: false, refused: true, summary: err.message };
    } finally { this.save(); }
  }

  async imageQc(id, { fix = false } = {}) {
    const s = this.scene(id);
    this.need(!s.startImage, `${sceneLabel(s.number)} reuses ${sceneLabel(s.startImage?.from)}'s picture — QC that scene instead.`);
    this.need(s.image?.status === 'done', `${sceneLabel(s.number)} has no image yet.`);
    if (fix) return this.#imageQcAndFix(s, { manual: true });
    return this.task(`imageqc:${id}`, `QC image ${s.number}`, () => this.#runImageQc(s));
  }

  // ---------- 10. approval ----------
  approveImage(id, approved = true) {
    const s = this.scene(id);
    this.need(!s.startImage, `${sceneLabel(s.number)} follows ${sceneLabel(s.startImage?.from)}'s approval.`);
    this.need(!approved || s.image?.status === 'done', 'No image to approve.');
    s.imageApproved = approved;
    if (approved) s.imageApprovedAt = Date.now();
    this.save();
  }

  // Bulk approval from Step 10 (skips scenes that reuse another scene's image or have no image yet).
  approveImages(ids) {
    let n = 0;
    for (const id of ids) {
      const s = this.scene(id);
      if (s.startImage || s.image?.status !== 'done' || s.imageApproved) continue;
      s.imageApproved = true; s.imageApprovedAt = Date.now(); n++;
    }
    this.log(`Approved ${n} image(s)`);
    this.save();
    return n;
  }

  useImageAttempt(id, n) {
    const s = this.scene(id);
    const a = s.imageAttempts.find((x) => x.n === n);
    this.need(a, 'Unknown attempt');
    s.image = { status: 'done', provider: 'higgsfield', url: a.url, file: a.file, jobId: a.jobId, prompt: a.prompt, at: a.at, attempt: n };
    s.imageApproved = false;
    this.save();
  }

  // ---------- 11. scan video prompts ----------
  scanVideoPrompts() {
    const settings = this.getSettings();
    const model = modelInfo(settings.clipModel);
    setClipModel(settings.clipModel);
    let prevCam = '';
    for (const s of this.p.scenes) {
      const t = stripEditing(s.videoPrompt || ''); // "Editing:" notes are not sent to Kling
      const L = [];
      if (!/^Subject\s*:/im.test(t)) L.push({ level: 'warn', msg: 'No "Subject:" line.' });
      const shots = t.match(/^SHOT\s*\d+/gim) || [];
      if (!shots.length) L.push({ level: 'warn', msg: 'No SHOT beats — multi-shot camera works best with SHOT 1/2/3 lines.' });
      const cam = (t.match(/^Camera\s*:\s*(.+)$/im) || [])[1]?.trim().toLowerCase() || '';
      if (!cam) L.push({ level: 'warn', msg: 'No "Camera:" line.' });
      else if (cam === prevCam) L.push({ level: 'error', msg: 'Same camera move as the previous scene — vary it.' });
      prevCam = cam;
      const d = s.duration || 0;
      if (!d) L.push({ level: 'warn', msg: 'No duration — clip will default to 5s.' });
      if (d > model.maxDuration) L.push({ level: 'error', msg: `${d}s is longer than ${model.label}'s ${model.maxDuration}s limit — split this scene.` });
      if (d && d < 3) L.push({ level: 'warn', msg: `${d}s is under the 3s minimum — the clip will be trimmed in the edit.` });
      for (const m of t.matchAll(/\((\d+(?:\.\d+)?)\s*[–—-]\s*(\d+(?:\.\d+)?)\s*s?\)/g)) {
        if (d && parseFloat(m[2]) > d + 0.5) { L.push({ level: 'warn', msg: `SHOT window (${m[1]}–${m[2]}s) runs past the ${d}s clip.` }); break; }
      }
      if (!/no lip[- ]?sync/i.test(t)) L.push({ level: 'warn', msg: 'Missing "No lip sync." line.' });
      for (const m of mouthWords(t)) L.push({ level: 'warn', id: `mouth:${m.word.toLowerCase()}`, msg: `"${m.word}" needs mouth movement (Kling animates the mouth, which breaks "No lip sync"). In: “${m.sentence}”. Try: ${m.suggestion}` });
      const missingEl = !settings.bindKlingElements ? [] : (s.characters || []).map((cid) => this.p.characters.find((c) => c.id === cid)).filter((c) => c && !c.elementId);
      if (missingEl.length) L.push({ level: 'warn', msg: `No Kling element for: ${missingEl.map((c) => c.name).join(', ')}.` });
      if (settings.bindKlingElements && (s.elements || []).length > model.elements) L.push({ level: 'info', msg: model.elements ? `Only the first ${model.elements} elements bind on ${model.label}.` : `${model.label} does not bind Kling elements — characters come from the start image.` });
      for (const l of L) l.ignored = !!l.id && (s.lintIgnore || []).includes(l.id);
      s.lint = { ...s.lint, video: L };
    }
    this.p.videoScanAt = Date.now();
    this.save();
  }

  // ---------- 12. clips ----------
  clipDuration(s) {
    const m = modelInfo(this.getSettings().clipModel);
    return Math.min(m.maxDuration, Math.max(m.minDuration || 3, Math.ceil(s.duration || 5)));
  }

  async generateClip(id, { prompt, auto = true } = {}) {
    const s = this.scene(id);
    const settings = this.getSettings();
    this.need(this.imageApprovedFor(s), s.startImage ? `Approve ${sceneLabel(s.startImage.from)}'s image first (${sceneLabel(s.number)} starts from it).` : `Approve scene ${s.number}'s image first.`);
    return this.task(`clip:${id}`, `Clip for scene ${s.number}`, async () => {
      this.bindElements();
      const gen = this.gen();
      const n = (s.clipAttempts?.length || 0) + 1;
      const model = modelInfo(settings.clipModel);
      // Same settings for every model: where a model has no multi-shot switch (Kling 4.0, Seedance 2.5) the
      // choice goes into the prompt, so the SHOT beats are cut as separate shots (or kept as one shot).
      const shotNote = model.multiShot ? '' : settings.multiShot
        ? '\nMulti-shot: cut between the SHOT beats above as separate camera shots, in order, matching their timings.'
        : '\nSingle continuous shot: no cuts; follow the SHOT beats as one smooth camera move.';
      const basePrompt = prompt || `${composeVideoPrompt(s, this.p.script.sharedNegative)}${/SHOT\s*\d/i.test(s.videoPrompt || '') ? shotNote : ''}`;
      const elements = settings.bindKlingElements && model.elements ? (s.elements || []).slice(0, model.elements) : [];
      s.clip = { status: 'running', provider: model.provider, model: settings.clipModel, at: Date.now(), attempt: n, duration: this.clipDuration(s) };
      s.clipApproved = false;
      this.touch();
      try {
        const args = [
          { name: 'prompt', value: this.withElementRefs(basePrompt, elements) },
          { name: 'duration', value: String(this.clipDuration(s)) },
          { name: 'resolution', value: settings.clipResolution },
          // Kling 3.0 / 4.0 follow the first frame's shape (scene images are 16:9); omni takes an explicit ratio.
          ...(model.aspect ? [{ name: 'aspect_ratio', value: settings.clipAspect }] : []),
          // Only the options the chosen model has (Kling 4.0 has no multi-shot or audio switch).
          ...(model.multiShot ? [{ name: 'prefer_multi_shots', value: String(!!settings.multiShot) }] : []),
          ...(model.audio ? [{ name: 'enable_audio', value: String(!!settings.clipAudio) }] : []),
        ];
        if (elements.length) args.push({ name: 'elements', value: JSON.stringify(elements.map((e) => ({ id: e.id, bindName: e.name }))) });
        const inputName = model.input;
        const start = await this.startFrameFor(s);
        s.clip.startFrom = start.label;
        s.clip.detail = null;
        this.touch();
        if (model.provider === 'higgsfield') {
          // Higgsfield Seedance 2.5: the approved scene image is the start frame; the song stays the soundtrack.
          const hres = await this.hub.call('higgsfield', 'generate_video', {
            params: {
              model: settings.clipModel, prompt: basePrompt, mode: 'omni_reference', duration: this.clipDuration(s),
              resolution: settings.clipResolution, aspect_ratio: settings.clipAspect, generate_audio: !!settings.clipAudio, use_unlim: false,
              medias: [{ value: await this.higgsStartRef(start.asset), role: model.input }],
            },
            context: `${sceneLabel(s.number)} clip for a scripted kids music video, animated from its approved keyframe.`,
          });
          if (hres?.recovery_tool || hres?.unlim_choice) throw new Error(`Higgsfield needs a decision: ${JSON.stringify(hres).slice(0, 300)}`);
          const jobId = findHiggsJobId(hres);
          this.need(jobId, `Higgsfield returned no job id: ${JSON.stringify(hres).slice(0, 200)}`);
          s.clip.jobId = jobId;
          this.touch();
          const hurl = await gen.higgsWait(jobId, 'video', (pr) => { s.clip.detail = pr.detail; this.touch(); });
          const hfile = await this.download(hurl, this.sub('clips', `${fileTag(s)}_v${n}.mp4`));
          s.clip = { ...s.clip, status: 'done', took: Math.round((Date.now() - (s.clip.at || Date.now())) / 1000), url: hurl, file: hfile, hfUrl: hurl, prompt: basePrompt, at: Date.now() };
          s.clipAttempts = [...(s.clipAttempts || []), { n, file: hfile, url: hurl, hfUrl: hurl, jobId, provider: 'higgsfield', prompt: basePrompt, at: Date.now() }];
          this.log(`${sceneLabel(s.number)}: clip v${n} ready (${model.label})`);
          if (auto && settings.autoQc && settings.autoClipQc) await this.#clipQcAndFix(s);
          return;
        }
        const res = await this.hub.call('kling', 'image_to_video', {
          model: settings.clipModel, arguments: args,
          inputs: [{ name: inputName, inputType: 'URL', url: await this.klingUrlFor(start.asset) }],
          rationale: `${sceneLabel(s.number)} clip for the user's kids' music video: approved keyframe as first frame, multi-shot camera per the SHOT beats, bound character elements.`,
        });
        const gid = findId(res, /generation_?id|task_?id/i);
        this.need(gid, `Kling returned no generation id: ${JSON.stringify(res).slice(0, 200)}`);
        s.clip.jobId = gid;
        this.touch();
        const url = await gen.klingWait(gid, 'video', (pr) => { s.clip.detail = pr.detail; this.touch(); });
        const file = await this.download(url, this.sub('clips', `${fileTag(s)}_v${n}.mp4`));
        s.clip = { ...s.clip, status: 'done', took: Math.round((Date.now() - (s.clip.at || Date.now())) / 1000), url, file, prompt: basePrompt, at: Date.now() };
        s.clipAttempts = [...(s.clipAttempts || []), { n, file, url, jobId: s.clip.jobId, prompt: basePrompt, at: Date.now() }];
        this.log(`${sceneLabel(s.number)}: clip v${n} ready`);
      } catch (err) {
        s.clip = { ...s.clip, status: 'error', error: err.message };
        this.log(`${sceneLabel(s.number)}: clip failed — ${err.message}`);
        return;
      }
      if (auto && settings.autoQc && settings.autoClipQc) await this.#clipQcAndFix(s);
    });
  }

  // ---------- 13. clip QC ----------
  async #clipQcAndFix(s, { manual = false } = {}) {
    const settings = this.getSettings();
    // Pressed by the person: use the failed result already on screen instead of re-checking.
    const verdict = manual && s.clip.qc && !s.clip.qc.pass ? s.clip.qc : await this.#runClipQc(s, { manual });
    if (verdict.pass || (verdict.refused && !manual)) return;
    // Clips cost Kling credits: automatic runs never re-roll on a technical-only result, and only re-roll on a
    // Claude verdict when "Auto-regenerate clips" is on. Pressing Auto-fix / Regenerate with fix always re-rolls.
    if (!manual) {
      if (verdict.mode !== 'claude') { this.log(`${sceneLabel(s.number)}: clip technical check flagged "${verdict.summary}" — not regenerating automatically; review it in Step 13/14`); return; }
      if (!settings.autoRegenClips) { this.log(`${sceneLabel(s.number)}: clip QC failed (${verdict.summary}) — not regenerating automatically (Settings → Auto-regenerate clips is off). Use "Regenerate with fix" if you want a new version.`); return; }
      const tries = (s.clipAttempts || []).length;
      if (tries > settings.qcMaxRetries) { this.log(`${sceneLabel(s.number)}: clip still failing QC after ${tries} attempts — needs human review`); return; }
    }
    this.log(`${sceneLabel(s.number)}: clip QC failed (${verdict.summary}) — regenerating on Kling ${verdict.fix_prompt ? "with Claude's corrected Video Prompt" : 'with the current Video Prompt'}`);
    this.busy.delete(`clip:${s.id}`);
    const fixed = verdict.fix_prompt ? composeVideoPrompt({ ...s, videoPrompt: verdict.fix_prompt }, this.p.script.sharedNegative) : undefined;
    await this.generateClip(s.id, { prompt: fixed, auto: true });
  }

  async #runClipQc(s, _opts = {}) {
    const settings = this.getSettings();
    s.clip.qcStatus = 'running';
    s.clip.qcStep = 'uploading to Higgsfield sandbox';
    this.touch();
    try {
      if (this.knownHfUrl(s)) { s.clip.qcStep = 'using the copy already in Higgsfield'; this.touch(); }
      const hfUrl = await this.clipHfUrl(s);
      const long = settings.clipResolution === '1080p' ? 1920 : 1280;
      const short = settings.clipResolution === '1080p' ? 1080 : 720;
      const [w, h] = settings.clipAspect === '9:16' ? [short, long] : settings.clipAspect === '1:1' ? [short, short] : [long, short];
      const { tech, sheets } = await this.sandbox.clipQc(hfUrl, s.clip.duration || this.clipDuration(s), w, h, (step) => { s.clip.qcStep = step; this.touch(); });
      const sheetFiles = sheets.map((im, i) => {
        const f = this.sub('qc', `${fileTag(s)}_clip_v${s.clip.attempt}_sheet${i + 1}.jpg`);
        fs.writeFileSync(f, Buffer.from(im.base64, 'base64'));
        return f;
      });
      const chars = (s.characters || []).map((cid) => this.p.characters.find((c) => c.id === cid)).filter((c) => c?.sheet?.files?.[0])
        .map((c) => ({ name: c.name, file: c.sheet.files[0] }));
      let verdict;
      if (this.useClaude()) {
        s.clip.qcStep = 'AI frame review';
        this.touch();
        verdict = await this.qc().checkClip({ scene: s, prompt: s.clip.prompt || s.videoPrompt, sheets, tech, characters: chars });
        verdict.mode = 'claude';
      } else {
        verdict = { pass: true, mode: 'technical', score: tech.problems?.length ? 0 : 100, issues: [], fix_prompt: null,
          summary: tech.problems?.length ? `Technical check failed: ${tech.problems[0]}` : 'Technical check passed: duration, resolution, no black or frozen frames. Look through the frame sheets yourself before approving.' };
      }
      if (tech.problems?.length) {
        verdict.pass = false;
        verdict.issues = [...tech.problems.map((p) => ({ severity: 'major', category: 'motion_artifact', description: `Technical: ${p}`, frame: '' })), ...verdict.issues];
      }
      s.clip.qc = softenClipQc({ ...verdict, tech, sheets: sheetFiles, at: Date.now() });
      s.clip.qcStatus = verdict.pass ? 'pass' : 'fail';
      fs.writeFileSync(this.sub('qc', `${fileTag(s)}_clip_v${s.clip.attempt}.json`), JSON.stringify({ verdict, tech }, null, 2));
      return verdict;
    } catch (err) {
      s.clip.qcStatus = 'error';
      s.clip.qcError = err.message;
      this.log(`${sceneLabel(s.number)}: clip QC error — ${err.message}`);
      return { pass: false, refused: true, summary: err.message };
    } finally { this.save(); }
  }

  async clipQc(id, { fix = false } = {}) {
    const s = this.scene(id);
    this.need(s.clip?.status === 'done', `${sceneLabel(s.number)} has no clip yet.`);
    if (fix) return this.#clipQcAndFix(s, { manual: true });
    return this.task(`clipqc:${id}`, `QC clip ${s.number}`, () => this.#runClipQc(s));
  }

  // ---------- 14. approval ----------
  approveClip(id, approved = true) {
    const s = this.scene(id);
    this.need(!approved || s.clip?.status === 'done', 'No clip to approve.');
    s.clipApproved = approved;
    if (approved) s.clipApprovedAt = Date.now();
    this.save();
  }

  // Higgsfield copy of a scene's current clip: uploaded once per clip file and remembered on the clip and its
  // version entry, so QC / re-QC / last frame / final render never upload the same file again.
  knownHfUrl(s) {
    if (s.clip?.hfUrl) return s.clip.hfUrl;
    return (s.clipAttempts || []).find((a) => a.file === s.clip?.file && a.hfUrl)?.hfUrl || null;
  }

  async clipHfUrl(s) {
    let url = this.knownHfUrl(s);
    if (!url) {
      this.log(`${sceneLabel(s.number)}: uploading the clip to Higgsfield (once)`);
      url = (await this.sandbox.uploadLocal(s.clip.file)).url;
    }
    s.clip.hfUrl = url;
    const a = (s.clipAttempts || []).find((x) => x.file === s.clip.file);
    if (a) a.hfUrl = url;
    return url;
  }

  useClipAttempt(id, n) {
    const s = this.scene(id);
    const a = s.clipAttempts.find((x) => x.n === n);
    this.need(a, 'Unknown attempt');
    s.clip = { status: 'done', provider: 'kling', url: a.url, file: a.file, prompt: a.prompt, at: a.at, attempt: n, duration: this.clipDuration(s), hfUrl: a.hfUrl, jobId: a.jobId };
    s.clipApproved = false;
    this.save();
  }

  // ---------- overlays ----------
  setOverlays(list) {
    this.p.overlays = list.map((o, i) => ({ id: o.id || `ov-${Date.now()}-${i}`, ...o }));
    this.save();
  }

  // Edit-only segments from the script (no new clip): cut from other scenes' clips in the final edit.
  cutaways() {
    if (!this.p?.script?.file || !fs.existsSync(this.p.script.file)) return [];
    try { return parseCutaways(fs.readFileSync(this.p.script.file, 'utf8')); } catch { return []; }
  }

  // Option 2 of Step 15: everything needed to assemble the episode elsewhere (e.g. in a Claude chat) — the
  // approved clips in song order with their generation IDs (Kling or Higgsfield), scene windows, song and overlays.
  assemblyMetadata() {
    const p = this.p;
    const lyricAt = new Map((p.timing?.proposals || []).filter((x) => x.method === 'lyrics').map((x) => [String(x.number), x.new.start]));
    const rows = p.scenes.map((s, i) => {
      const r = sceneRange(s);
      const a = (s.clipAttempts || []).find((x) => x.file === s.clip?.file);
      return {
        order: i + 1, scene: String(s.number), name: s.name, start: r?.start ?? null, end: r?.end ?? null,
        length: r ? Math.round((r.end - r.start) * 100) / 100 : s.duration, approved: !!s.clipApproved,
        jobId: s.clip?.jobId || a?.jobId || null, provider: s.clip?.provider || a?.provider || 'kling', model: s.clip?.model || null, version: s.clip?.attempt || null, klingUrl: s.clip?.url || null,
        hfUrl: s.clip?.hfUrl || a?.hfUrl || null, file: s.clip?.file || null, lyric: s.lyrics || '', lyricAt: lyricAt.get(String(s.number)) ?? null,
      };
    }).sort((x, y) => (x.start ?? 1e9) - (y.start ?? 1e9));
    const t = (x) => (x == null ? '?' : formatTime(x));
    const settings = this.getSettings();
    const ok = rows.filter((r) => r.approved && r.jobId);
    const overlays = (p.overlays || []).filter((o) => o.type === 'text' || o.type === 'image');
    const lines = [
      `Assemble the final video for "${p.script?.title || p.name}".`,
      '',
      `Song: ${p.song?.file ? path.basename(p.song.file) : '(not uploaded)'}${p.song?.url ? ` — ${p.song.url}` : ''}${p.song?.duration ? ` — ${p.song.duration}s` : ''}`,
      `Output: ${settings.finalWidth}x${settings.finalHeight}, 30 fps, MP4. Song mastered to ${settings.lufs} LUFS / ${settings.truePeak} dBTP. The song is the only audio.`,
      'Rules: place each clip on the song timeline at its Start, in this order, and cut it at its End (frame-accurate, no drift). Skip any still frames at the very start of a clip so motion lands on the lyric; if a clip is shorter than its window, hold its last frame. No transitions unless noted.',
      '',
      '| # | Scene | Name | Start | End | Length (s) | Generation ID | Version | Lyric starts at | Video URL |',
      '|---|---|---|---|---|---|---|---|---|---|',
      ...rows.map((r, i) => `| ${i + 1} | ${r.scene} | ${r.name.replace(/\|/g, '/')} | ${t(r.start)} | ${t(r.end)} | ${r.length ?? '?'} | ${r.jobId || '—'} | ${r.version ? `v${r.version}` : '—'} | ${r.lyricAt != null ? t(r.lyricAt) : '—'} | ${r.klingUrl || '—'} |${r.approved ? '' : ' NOT APPROVED'}`),
      '',
      overlays.length ? 'Overlays (burn in exactly as written, white text with a dark outline):' : 'Overlays: none.',
      ...(overlays.length ? ['| Text / image | Start | End | Position |', '|---|---|---|---|',
        ...overlays.map((o) => `| ${o.type === 'image' ? `[image] ${path.basename(o.file || '')}${o.hfUrl ? ` ${o.hfUrl}` : ''}` : `"${o.text}"`} | ${t(+o.start)} | ${t(+o.end)} | ${o.position || 'bottom'} |`)] : []),
    ];
    const cuts = this.cutaways();
    if (cuts.length) {
      lines.push('', 'Edit-only segments (no new clip — cut from these scenes\' approved clips; a still = one frame held):',
        '| Segment | Start | End | From | Generation ID of the source |', '|---|---|---|---|---|',
        ...cuts.map((c) => { const r = rows.find((x) => x.scene === String(c.source)); return `| ${c.label} | ${t(c.start)} | ${t(c.end)} | ${sceneLabel(c.source)}${c.still ? ' (still)' : ''} | ${r?.jobId || '—'} |`; }));
    }
    const ids = ok.map((r) => `${sceneLabel(r.scene)}: ${r.jobId}`).join('\n');
    const text = lines.join('\n');
    const file = this.sub('final', `${slug(p.name)}_assembly.md`);
    fs.writeFileSync(file, text);
    return { rows, cuts, text, ids, file, missing: rows.filter((r) => !r.approved || !r.jobId).map((r) => r.scene) };
  }

  // Re-reads the overlays written in the script (.md). Replaces earlier script overlays; keeps logos/images and
  // captions added by hand in Step 15.
  reloadOverlays({ quiet = false } = {}) {
    this.need(this.p?.script?.file && fs.existsSync(this.p.script.file), 'Load the script first.');
    const fresh = scriptOverlays(fs.readFileSync(this.p.script.file, 'utf8'));
    const kept = (this.p.overlays || []).filter((o) => o.source !== 'script');
    this.p.overlays = [...kept, ...fresh].sort((a, b) => (+a.start) - (+b.start));
    if (!quiet) this.log(`Overlays: ${fresh.length} from the script (${kept.length} added by hand kept)`);
    this.save();
    return fresh.length;
  }

  // Words the person marked as correct in overlay captions (names, made-up song words).
  addSpellOk(word) {
    this.p.spellOk = [...new Set([...(this.p.spellOk || []), String(word)])];
    this.save();
  }

  addOverlayImage(file) {
    const target = this.sub('overlays', path.basename(file));
    if (path.resolve(file) !== path.resolve(target)) fs.copyFileSync(file, target);
    this.p.overlays.push({ id: `ov-${Date.now()}`, type: 'image', file: target, start: 0, end: Math.min(10, this.p.song?.duration || 10), position: 'top-right', size: 0.12 });
    this.save();
  }

  // ---------- 15. final assembly ----------
  // allowNoSong: a Short made from a script may have no song — the clips' own audio is the soundtrack.
  async assemble({ force = false, allowNoSong = false } = {}) {
    const p = this.p;
    const settings = this.getSettings();
    this.need(p.song?.url || allowNoSong, 'Upload the song first.');
    const notApproved = p.scenes.filter((s) => !s.clipApproved);
    this.need(force || !notApproved.length, `Approve every clip first (missing: scenes ${notApproved.map((s) => s.number).join(', ')}).`);
    return this.task('final', 'Assembling final video', async () => {
      p.final = { status: 'running', step: 'uploading clips', at: Date.now() };
      this.touch();
      try {
        const clips = [];
        let cursor = 0;
        // Where each scene's lyric is actually sung (measured in Step 4) — the final QC checks the cut against it.
        const lyricAt = new Map((p.timing?.proposals || []).filter((x) => x.method === 'lyrics' && x.new?.start > 0).map((x) => [String(x.number), x.new.start]));
        for (const s of p.scenes) {
          if (!s.clip?.file) continue;
          const hfUrl = await this.clipHfUrl(s);
          const r = sceneRange(s);
          clips.push({ url: hfUrl, start: r ? r.start : cursor, scene: String(s.number), lyric_at: lyricAt.get(String(s.number)) ?? null });
          cursor = (r ? r.start : cursor) + (s.duration || 5);
        }
        // Edit-only segments written in the script (peeks, title card over a still, recap cuts): cut from the
        // named scene's approved clip instead of freezing the previous clip through them.
        for (const c of this.cutaways()) {
          const src = this.findScene(c.source);
          if (src?.clip?.file) clips.push({ url: await this.clipHfUrl(src), start: c.start, scene: `${c.label} · ${sceneLabel(c.source)}`, cut: !c.still, still: c.still, lyric_at: null });
          else if (c.still && src?.image?.url) clips.push({ url: src.image.url, start: c.start, scene: `${c.label} · ${sceneLabel(c.source)}`, image: true, lyric_at: null });
          else this.log(`Edit-only segment ${c.label} (${formatTime(c.start)}) needs ${sceneLabel(c.source)}'s clip — not available, the previous clip is held instead`);
        }
        clips.sort((a, b) => a.start - b.start);
        if (clips.length) clips[0].start = 0;
        if (!p.overlays.some((o) => o.type === 'text') && p.script?.file && fs.existsSync(p.script.file)) {
          const n = this.reloadOverlays();
          if (n) this.log(`Added ${n} on-screen text overlay(s) from the script's Editing notes`);
        }
        const overlays = [];
        for (const o of p.overlays) {
          if (o.type === 'image') {
            if (!o.hfUrl) o.hfUrl = (await this.sandbox.uploadLocal(o.file)).url;
            overlays.push({ type: 'image', url: o.hfUrl, start: +o.start, end: +o.end, position: o.position, size: +o.size || 0.12 });
          } else if (o.text?.trim()) {
            overlays.push({ type: 'text', text: o.text, start: +o.start, end: +o.end, position: o.position || 'bottom', size: +o.size || 0.075, color: o.color || 'white' });
          }
        }
        const finalName = `${slug(p.name)}_Full.mp4`;
        const upload = await this.sandbox.createUploadSlot(finalName, 'video/mp4');
        p.final.step = 'rendering in Higgsfield sandbox';
        this.touch();
        const { result, sheets } = await this.sandbox.assemble({
          song_url: p.song?.url || null, clips, overlays,
          total_duration: p.song?.url ? null : Math.max(...p.scenes.map((x) => { const r = sceneRange(x); return r ? r.end : 0; }), clips.reduce((t, c) => Math.max(t, c.start), 0) + 5),
          width: settings.finalWidth, height: settings.finalHeight, fps: 30,
          lufs: settings.lufs, true_peak: settings.truePeak, upload, trim_lead: settings.trimClipLeadIn !== false,
        }, (step) => { p.final.step = step; this.touch(); });
        this.need(result.uploaded, 'The sandbox could not upload the final video.');
        await this.sandbox.confirm(upload.media_id, 'video');
        p.final.step = 'downloading';
        this.touch();
        const file = await this.download(upload.url, this.sub('final', finalName));
        const sheetFiles = sheets.map((im, i) => {
          const f = this.sub('qc', `final_sheet${i + 1}.jpg`);
          fs.writeFileSync(f, Buffer.from(im.base64, 'base64'));
          return f;
        });
        let visual = null;
        if (this.useClaude() && sheets.length) {
          p.final.step = 'AI review of the full episode';
          this.touch();
          const overlayText = p.overlays.map((o) => `${o.type === 'image' ? '[logo/image]' : `"${o.text}"`} ${formatTime(+o.start)}–${formatTime(+o.end)} at ${o.position}`).join('\n') || 'none';
          visual = await this.qc().checkClip({
            scene: { number: 'Final', name: p.name },
            prompt: `Full assembled episode "${p.script.title}". Scenes in order:\n${p.scenes.map((s) => `${s.timecode} ${sceneLabel(s.number)}: ${s.name}`).join('\n')}\n\nExpected overlays (these ARE allowed text):\n${overlayText}\n\nCheck overlays are legible, correctly timed and not covering faces, scene order is right, no black or broken frames. Read every overlay letter by letter: its spelling, capitalisation and punctuation must match the expected text exactly — report any typo, missing or swapped letter, or misspelled word as a major issue.`,
            sheets, tech: { checks: result.checks }, characters: [],
          });
        }
        const allPassed = result.checks.every((c) => c.pass) && (!visual || visual.pass);
        p.final = { status: 'done', timeline: result.timeline || [], took: Math.round((Date.now() - (p.final.at || Date.now())) / 1000), file, url: upload.url, checks: result.checks, lufs: result.lufs, truePeak: result.true_peak, duration: result.duration, visual, sheets: sheetFiles, allPassed, at: Date.now() };
        this.log(`Final video ready: ${file} — ${allPassed ? 'all QC checks passed' : 'some QC checks failed'}`);
      } catch (err) {
        p.final = { ...p.final, status: 'error', error: err.message };
        throw err;
      }
    });
  }

  // ---------- 16. preview & download ----------
  // Copies the final MP4 to a place the person chose and records it.
  saveFinalCopy(dest) {
    const f = this.p?.final;
    this.need(f?.status === 'done' && f.file && fs.existsSync(f.file), 'Render the final video first (step 15).');
    if (!/\.mp4$/i.test(dest)) dest += '.mp4';
    if (path.resolve(dest) !== path.resolve(f.file)) fs.copyFileSync(f.file, dest);
    f.downloads = [...(f.downloads || []), { path: dest, at: Date.now(), bytes: fs.statSync(dest).size }];
    this.log(`Final video saved to ${dest}`);
    this.save();
    return dest;
  }

  async download(url, file) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Download failed (${r.status}) for ${url.slice(0, 80)}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
    return file;
  }
}
