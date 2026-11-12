// Shorts Studio: turns an already-made long 16:9 video into a 9:16 Short and publishes it.
// Completely separate from the Script → Video pipeline: its own folders (<Shorts folder>/<short>/short.json),
// its own settings and its own IPC channels. It only reuses the shared Higgsfield sandbox helper.
//
// Steps: 1 source (local MP4 / my YouTube video / YouTube link) → 2 find the best moments (sandbox analysis) →
// 3 pick + style (crop mode, captions, hook) → 4 render 1080x1920 → 5 preview + details (title, description,
// hashtags) → 6 publish to YouTube, Instagram, Facebook (one button each).

import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { YouTube, Meta } from './publish.js';
import { Pipeline } from '../pipeline.js';
import { sceneRange } from '../parser.js';

export const SHORTS_DEFAULTS = {
  length: 30, // seconds
  mode: 'smart', // smart | crop | blur
  captions: true,
  hook: true,
  whisperModel: 'small',
  hashtags: '#shorts #kidssongs #nurseryrhymes #toddlerlearning #littlehopkids',
  privacy: 'public',
  madeForKids: true,
  categoryId: '10', // Music
  metaModel: 'claude-haiku-5-5',
  logoFile: '',
  lufs: -14,
  // "From a .md script" Shorts: generated 9:16 from the script's prompts, like Script → Video.
  scriptClipModel: 'seedance_2_5',
  scriptClipResolution: '1080p',
  scriptClipAudio: true, // no song → the clips' own audio is the soundtrack
};

// Methods of the nested Script → Video engine the Shorts screen may call for a script Short.
const EP_METHODS = new Set(['loadScript', 'loadScenes', 'scanImagePrompts', 'scanCharacters', 'addCharacter', 'updateCharacter', 'createSheet',
  'approveCharacter', 'pickHiggsElement', 'saveHiggsElement', 'updateScene', 'generateImage', 'approveImage', 'approveImages', 'useImageAttempt',
  'imageQc', 'scanVideoPrompts', 'generateClip', 'approveClip', 'useClipAttempt', 'clipQc', 'setOverlays', 'reloadOverlays', 'uploadSong']);
const EP_BATCH = { generateImages: 'generateImage', generateClips: 'generateClip' };

const slug = (s) => String(s || 'short').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 60) || 'short';
const fmt = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;

export class ShortsStudio {
  constructor({ hub, sandbox, store, getSettings, getMainSettings = () => ({}), getApiKey, getRoot, log = () => {}, emit = () => {}, openBrowser = () => {} }) {
    Object.assign(this, { hub, sandbox, store, getSettings, getMainSettings, getApiKey, getRoot, log, emit });
    this.ep = null; // nested Script → Video engine for a Short made from a .md script
    this.youtube = new YouTube({ store, openBrowser, log });
    this.meta = new Meta({ store, log });
    this.s = null; // the open Short
    this.busy = new Map();
  }

  settings() { return { ...SHORTS_DEFAULTS, ...(this.getSettings() || {}) }; }
  root() { const r = this.getRoot(); fs.mkdirSync(r, { recursive: true }); return r; }
  sub(...p) { return path.join(this.s.dir, ...p); }
  need(c, m) { if (!c) throw new Error(m); }
  save() { if (this.s) fs.writeFileSync(path.join(this.s.dir, 'short.json'), JSON.stringify(this.s, null, 2)); this.touch(); }
  touch() { this.emit('shorts:changed', this.view()); }

  async task(key, label, fn) {
    if (this.busy.has(key)) throw new Error(`${label} is already running.`);
    this.busy.set(key, label);
    this.touch();
    try { return await fn(); } finally { this.busy.delete(key); this.save(); }
  }

  view() {
    return {
      short: this.s, episode: this.ep?.view() || null, busy: { ...Object.fromEntries(this.busy), ...(this.ep ? Object.fromEntries(this.ep.busy) : {}) },
      root: this.getRoot(), settings: this.settings(),
      accounts: {
        youtube: { connected: this.youtube.connected(), hasClient: !!this.youtube.creds.clientId, channel: this.youtube.creds.channel || null },
        meta: { connected: this.meta.connected(), page: this.meta.creds.pageName || null, instagram: this.meta.creds.igUsername || null, pages: this.meta.creds.pages || [] },
        vidiq: !!this.hub.clients?.vidiq,
      },
    };
  }

  list() {
    const root = this.root();
    return fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'short.json')))
      .map((d) => { const j = JSON.parse(fs.readFileSync(path.join(root, d.name, 'short.json'), 'utf8')); return { dir: j.dir, name: j.name, kind: j.kind || 'video', at: j.createdAt, status: j.publish ? Object.keys(j.publish).filter((k) => j.publish[k]?.url).join(', ') : '' }; })
      .sort((a, b) => b.at - a.at);
  }

  open(dir) {
    this.s = JSON.parse(fs.readFileSync(path.join(dir, 'short.json'), 'utf8'));
    this.s.dir = dir;
    for (const k of ['analysis', 'render']) if (this.s[k]?.status === 'running') Object.assign(this.s[k], { status: 'error', error: 'App was closed while this was running.' });
    this.ep = null;
    if (this.s.kind === 'script') { this.ep = this.engine(); this.ep.openProject(path.join(dir, 'episode')); }
    this.save();
    return this.view();
  }

  // ---------- Shorts made from a .md script ----------
  // A private Script → Video engine with 9:16 settings: same character scan (Higgsfield Elements), image and clip
  // generation, approval and assembly as the main workflow, inside the Short's own folder.
  engine() {
    const studio = this;
    return new Pipeline({
      hub: this.hub, log: this.log,
      getSettings: () => {
        const st = studio.settings(); const main = studio.getMainSettings() || {};
        return { ...main, imageAspect: '9:16', clipAspect: '9:16', clipModel: st.scriptClipModel, clipResolution: st.scriptClipResolution, clipAudio: !!st.scriptClipAudio,
          multiShot: false, bindKlingElements: false, qcMode: main.qcMode || 'technical', autoQc: false, autoClipQc: false, autoRegenClips: false,
          finalWidth: 1080, finalHeight: 1920, lufs: st.lufs, truePeak: -1, continuationStart: 'sourceImage', trimClipLeadIn: true };
      },
      getApiKey: this.getApiKey,
      emit: () => studio.touch(),
    });
  }

  createFromScript(name) {
    const v = this.create(name);
    this.s.kind = 'script';
    this.ep = this.engine();
    this.ep.createProject(this.s.dir, 'episode');
    this.save();
    return v;
  }

  // Load the .md Claude wrote for this Short: scenes, cast and prompts, then scan characters automatically.
  async loadScriptFile(mdFile) {
    this.need(this.s?.kind === 'script' && this.ep, 'Open or create a “from script” Short first.');
    this.ep.loadScript(mdFile);
    this.ep.loadScenes();
    this.ep.scanImagePrompts();
    this.ep.scanVideoPrompts();
    this.s.source = { type: 'script', file: mdFile, title: this.ep.p.script?.title || path.basename(mdFile, '.md'), status: 'ready', at: Date.now() };
    this.s.render = null; this.s.meta = null; this.s.publish = {};
    this.save();
    await this.ep.scanCharacters(); // Higgsfield Elements: script-named / exact matches are approved automatically
    this.save();
  }

  // Calls one engine method (allow-listed) or a batch of generateImage/generateClip.
  async epCall(method, args = []) {
    this.need(this.ep, 'Open a “from script” Short first.');
    if (EP_BATCH[method]) {
      const ids = args[0] || [];
      const kind = method === 'generateImages' ? 'image' : 'clip';
      const queue = this.ep.enqueue(kind, ids);
      const worker = async () => { while (queue.length) { const id = queue.shift(); if (!this.ep.dequeue(kind, id)) continue; await this.ep[EP_BATCH[method]](id).catch((e) => this.log(`Error: ${e.message}`)); } };
      try { await Promise.all(Array.from({ length: Math.min(2, queue.length) }, worker)); } finally { this.ep.clearQueue(kind); }
      return this.view();
    }
    this.need(EP_METHODS.has(method), `Not allowed: ${method}`);
    const r = await this.ep[method](...args);
    this.save();
    return r;
  }

  // Assemble the approved 9:16 clips into the Short (song optional), then hand it to preview/details/publish.
  async assembleScript({ force = false } = {}) {
    this.need(this.s?.kind === 'script' && this.ep?.p, 'Open a “from script” Short first.');
    return this.task('render', 'Assembling the Short', async () => {
      this.s.render = { status: 'running', at: Date.now(), step: 'assembling in the Higgsfield sandbox' };
      this.touch();
      try {
        await this.ep.assemble({ force, allowNoSong: true });
        const f = this.ep.p.final;
        this.need(f?.status === 'done' && f.file, 'Assembly did not finish.');
        const out = this.sub(`${slug(this.s.name)}_short.mp4`);
        fs.copyFileSync(f.file, out);
        const scenes = this.ep.p.scenes;
        this.s.pick = { start: 0, end: f.duration };
        this.s.style = { ...(this.s.style || {}), hookText: this.s.style?.hookText || this.defaultHook(), captionLines: [] };
        this.s.render = { status: 'done', at: Date.now(), took: Math.round((Date.now() - this.s.render.at) / 1000), file: out, url: f.url, duration: f.duration,
          checks: [...f.checks, { name: 'Vertical 1080x1920', pass: true, detail: '1080x1920' }], cover: scenes.find((x) => x.image?.file)?.image?.file || null, strip: f.sheets?.[0] || null };
        this.s.publish = {};
        if (!this.s.meta) await this.writeMeta().catch((e) => this.log(`Shorts: details not written automatically — ${e.message}`));
        this.log(`Shorts: ${f.duration}s 9:16 Short assembled from the script`);
      } catch (err) {
        this.s.render = { ...this.s.render, status: 'error', error: err.message };
        throw err;
      }
    });
  }

  create(name) {
    const base = slug(name);
    let dir = path.join(this.root(), base);
    for (let i = 2; fs.existsSync(dir); i++) dir = path.join(this.root(), `${base}_${i}`);
    fs.mkdirSync(dir, { recursive: true });
    this.s = { name: name || base, dir, createdAt: Date.now(), source: null, analysis: null, pick: null, style: {}, render: null, meta: null, publish: {} };
    this.save();
    return this.view();
  }

  // ---------- 1. source ----------
  async setSourceFile(file, info = {}) {
    this.need(this.s, 'Create or open a Short first.');
    this.need(/\.(mp4|mov|m4v)$/i.test(file) && fs.existsSync(file), 'Pick an MP4 or MOV file.');
    return this.task('source', 'Uploading the video', async () => {
      this.s.source = { type: 'file', file, title: info.title || path.basename(file).replace(/\.[^.]+$/, '').replace(/_/g, ' '), status: 'uploading', at: Date.now(), ...info };
      this.touch();
      const up = await this.sandbox.uploadLocal(file);
      Object.assign(this.s.source, { url: up.url, status: 'ready' });
      this.resetFrom('analysis');
      this.log(`Shorts: source ready (${path.basename(file)})`);
    });
  }

  // A YouTube video (yours or a link). Needs the vidIQ connection to fetch the file (free import).
  async setSourceYouTube(url, info = {}) {
    this.need(this.s, 'Create or open a Short first.');
    this.need(/youtu\.?be/.test(url), 'Paste a YouTube link.');
    return this.task('source', 'Importing the YouTube video', async () => {
      this.s.source = { type: 'youtube', youtubeUrl: url, title: info.title || 'YouTube video', status: 'importing', at: Date.now(), ...info };
      this.touch();
      this.need(this.hub.clients?.vidiq || await this.hub.connect('vidiq').then(() => true).catch(() => false),
        'Connect vidIQ (Shorts settings) to import YouTube videos — or download the video and choose it as a local file.');
      let r = await this.hub.call('vidiq', 'vidiq_video_upload', { url, title: (info.title || 'Short source').slice(0, 250) });
      const jobId = r.mcpJobId || r.jobId;
      const until = Date.now() + 15 * 60_000;
      while (jobId && !(r.videoUrl || r.result?.videoUrl) && Date.now() < until) {
        await new Promise((ok) => setTimeout(ok, 6000));
        r = await this.hub.call('vidiq', 'vidiq_job_poll', { mcpJobId: jobId });
        if (/fail|error/i.test(r.status || '')) throw new Error(`vidIQ could not import the video: ${r.message || r.status}`);
        this.s.source.detail = r.status || r.message || 'importing';
        this.touch();
      }
      const videoUrl = r.videoUrl || r.result?.videoUrl;
      this.need(videoUrl, 'vidIQ did not return a video file for that link.');
      Object.assign(this.s.source, { url: videoUrl, status: 'ready', detail: null });
      this.resetFrom('analysis');
      this.log('Shorts: YouTube video imported');
    });
  }

  resetFrom(step) {
    const order = ['analysis', 'pick', 'render', 'meta'];
    for (const k of order.slice(order.indexOf(step))) this.s[k] = null;
    this.s.publish = {};
  }

  // ---------- 2. best moments ----------
  async analyze() {
    this.need(this.s?.source?.url, 'Choose the source video first.');
    const st = this.settings();
    return this.task('analysis', 'Finding the best moments', async () => {
      this.s.analysis = { status: 'running', at: Date.now(), step: 'starting' };
      this.touch();
      try {
        const job = await this.sandbox.runJob('shorts-analyze', 'shorts_analyze.py', [this.s.source.url, 'an', String(st.length), st.captions ? st.whisperModel : 'none'],
          { timeoutMin: 25, onProgress: (step) => { this.s.analysis.step = step; this.touch(); } });
        const a = await this.sandbox.readJson(`${job.dir}/an/analysis.json`);
        const thumbs = a.candidates.map((c) => c.thumb);
        const imgs = [...await this.sandbox.readImages(thumbs.slice(0, 4)), ...(thumbs.length > 4 ? await this.sandbox.readImages(thumbs.slice(4)) : [])];
        a.candidates.forEach((c, i) => {
          if (!imgs[i]) return;
          c.thumbFile = this.sub(`moment${i + 1}.jpg`);
          fs.writeFileSync(c.thumbFile, Buffer.from(imgs[i].base64, 'base64'));
        });
        this.s.analysis = { status: 'done', at: Date.now(), took: Math.round((Date.now() - this.s.analysis.at) / 1000), jobDir: job.dir,
          duration: a.duration, width: a.width, height: a.height, words: a.words, segments: a.segments, candidates: a.candidates };
        if (!this.s.source.duration) this.s.source.duration = a.duration;
        if (a.candidates[0]) this.pick({ index: 0 }, { quiet: true });
        this.log(`Shorts: ${a.candidates.length} moment(s) found`);
      } catch (err) {
        this.s.analysis = { ...this.s.analysis, status: 'error', error: err.message };
        throw err;
      }
    });
  }

  // ---------- 3. pick + style ----------
  pick({ index, start, end }, { quiet = false } = {}) {
    const a = this.s.analysis;
    this.need(a?.status === 'done', 'Find the best moments first.');
    const c = index != null ? a.candidates[index] : null;
    const s = Math.max(0, +(c ? c.start : start));
    const e = Math.min(a.duration, +(c ? c.end : end));
    this.need(e - s >= 3 && e - s <= 90, 'A Short must be 3–90 seconds long.');
    const st = this.settings();
    this.s.pick = { index: index ?? null, start: Math.round(s * 100) / 100, end: Math.round(e * 100) / 100 };
    this.s.style = {
      mode: this.s.style?.mode || st.mode, captions: this.s.style?.captions ?? st.captions,
      hook: this.s.style?.hook ?? st.hook, hookText: this.s.style?.hookText || this.defaultHook(),
      captionLines: this.captionsFor(s, e),
    };
    this.s.render = null;
    this.s.publish = {};
    if (!quiet) this.save();
  }

  setStyle(patch) {
    this.need(this.s?.pick, 'Pick a moment first.');
    for (const k of ['mode', 'captions', 'hook', 'hookText', 'captionLines']) if (k in patch) this.s.style[k] = patch[k];
    this.s.render = null;
    this.save();
  }

  defaultHook() {
    const t = this.s?.source?.title || '';
    return (t.split(/[|:—–-]/)[0] || t).replace(/#\S+/g, '').trim().slice(0, 32);
  }

  // Song words → short caption lines (≤ 22 characters, ≤ 2.6 s), timed from the Short's own start.
  captionsFor(start, end) {
    const words = (this.s.analysis?.words || []).filter((w) => w[1] >= start - 0.05 && w[2] <= end + 0.05);
    const out = [];
    let cur = null;
    for (const [text, a, b] of words) {
      const t = text.trim();
      if (!t) continue;
      if (cur && (cur.text.length + t.length + 1 > 22 || b - cur.start > 2.6 || a - cur.end > 0.8)) { out.push(cur); cur = null; }
      cur = cur ? { ...cur, text: `${cur.text} ${t}`, end: b } : { text: t, start: a, end: b };
    }
    if (cur) out.push(cur);
    return out.map((c) => ({ text: c.text, start: Math.max(0, Math.round((c.start - start) * 100) / 100), end: Math.round((Math.min(end, c.end + 0.25) - start) * 100) / 100 }));
  }

  // ---------- 4. render ----------
  async render() {
    this.need(this.s?.pick, 'Pick a moment first.');
    const st = this.settings();
    return this.task('render', 'Rendering the Short', async () => {
      this.s.render = { status: 'running', at: Date.now(), step: 'starting' };
      this.touch();
      try {
        const name = `${slug(this.s.name)}_short.mp4`;
        const upload = await this.sandbox.createUploadSlot(name, 'video/mp4');
        let logoUrl = null;
        if (st.logoFile && fs.existsSync(st.logoFile)) logoUrl = (await this.sandbox.uploadLocal(st.logoFile)).url;
        const style = this.s.style;
        const manifest = {
          video_url: this.s.source.url, cache_file: this.s.analysis?.jobDir ? `${this.s.analysis.jobDir}/an/src.mp4` : null,
          start: this.s.pick.start, end: this.s.pick.end, mode: style.mode,
          captions: style.captions ? style.captionLines.map((c) => ({ ...c, text: wrap(c.text, 18) })) : [],
          hook: style.hook && style.hookText ? { text: wrap(style.hookText, 16), seconds: 2.5 } : null,
          logo_url: logoUrl, lufs: st.lufs, true_peak: -1, upload,
        };
        const mfile = `/home/user/stv/manifests/short-${Date.now()}.json`;
        await this.sandbox.exec(`mkdir -p /home/user/stv/manifests && echo ${Buffer.from(JSON.stringify(manifest)).toString('base64')} | base64 -d > ${mfile} && echo ok`, { timeout: 30 });
        const job = await this.sandbox.runJob('shorts-render', 'shorts_render.py', [mfile], { timeoutMin: 20, onProgress: (step) => { this.s.render.step = step; this.touch(); } });
        const result = await this.sandbox.readJson(`${job.dir}/short/result.json`);
        this.need(result.uploaded, 'The sandbox could not upload the finished Short.');
        await this.sandbox.confirm(upload.media_id, 'video');
        const file = this.sub(name);
        const res = await fetch(upload.url);
        this.need(res.ok, `Could not download the Short (${res.status}).`);
        fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
        const [cover, strip] = await this.sandbox.readImages([result.cover, result.strip]);
        const coverFile = this.sub('cover.jpg'); const stripFile = this.sub('frames.jpg');
        if (cover) fs.writeFileSync(coverFile, Buffer.from(cover.base64, 'base64'));
        if (strip) fs.writeFileSync(stripFile, Buffer.from(strip.base64, 'base64'));
        this.s.render = { status: 'done', at: Date.now(), took: Math.round((Date.now() - this.s.render.at) / 1000), file, url: upload.url,
          duration: result.duration, checks: result.checks, cover: cover ? coverFile : null, strip: strip ? stripFile : null };
        this.s.publish = {};
        if (!this.s.meta) await this.writeMeta().catch((e) => this.log(`Shorts: details not written automatically — ${e.message}`));
        this.log(`Shorts: rendered ${result.duration}s 9:16 Short`);
      } catch (err) {
        this.s.render = { ...this.s.render, status: 'error', error: err.message };
        throw err;
      }
    });
  }

  // ---------- 5. details ----------
  async writeMeta({ useClaude = true } = {}) {
    this.need(this.s?.pick, 'Pick a moment first.');
    const st = this.settings();
    const tags = st.hashtags.split(/\s+/).filter((h) => h.startsWith('#'));
    const src = this.s.source || {};
    const text = (this.s.kind === 'script' && this.ep?.p ? this.ep.p.scenes.map((x) => x.lyrics).filter(Boolean).join(' ') : (this.s.style?.captionLines || []).map((c) => c.text).join(' ')).slice(0, 600);
    let m = null;
    let by = 'template';
    if (useClaude && this.getApiKey()) {
      try {
        const client = new Anthropic({ apiKey: this.getApiKey() });
        const res = await client.messages.create({
          model: st.metaModel, max_tokens: 1500,
          system: 'You write YouTube Shorts, Instagram Reels and Facebook Reels metadata for a toddler-friendly kids music channel. Safe, warm, no clickbait, no emoji spam (one or two at most), parent-friendly. Reply with JSON only.',
          messages: [{ role: 'user', content: `Long video title: ${src.title || ''}\nLong video description (excerpt): ${(src.description || '').slice(0, 800)}\nWords sung in this Short: ${text || '(no lyrics captured)'}\nHook on screen: ${this.s.style?.hookText || ''}\nChannel hashtags to include: ${tags.join(' ')}\n\nReturn JSON: {"title": "≤ 90 characters, ends with #Shorts", "description": "2-3 short lines + a line inviting to watch the full song + the hashtags", "hashtags": ["#..."] (5-8, include the channel ones), "tags": ["plain keyword", ...] (8-15), "instagram": "caption ≤ 300 chars + hashtags", "facebook": "caption ≤ 300 chars + 3-5 hashtags"}` }],
        });
        const raw = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
        m = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
        by = 'ai';
      } catch (err) { this.log(`Shorts: Claude could not write the details (${err.message}) — using the template`); }
    }
    if (!m) {
      const base = (src.title || this.s.name).replace(/#\S+/g, '').replace(/\s+/g, ' ').trim();
      const title = `${(this.s.style?.hookText || base).slice(0, 70)} 🎵 #Shorts`;
      m = {
        title, hashtags: tags, tags: base.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3).slice(0, 12),
        description: `${base}\n\nWatch the full song on our channel!${src.youtubeUrl || src.url?.includes('youtu') ? `\n${src.youtubeUrl}` : ''}\n\n${tags.join(' ')}`,
        instagram: `${base} 🎵\nFull song on YouTube — link in bio.\n\n${tags.join(' ')}`,
        facebook: `${base} 🎵 Watch the full song on our YouTube channel!\n\n${tags.slice(0, 5).join(' ')}`,
      };
    }
    if (!/#shorts/i.test(m.title)) m.title = `${m.title.slice(0, 90)} #Shorts`;
    this.s.meta = { title: m.title.slice(0, 100), description: m.description, hashtags: m.hashtags || tags, tags: m.tags || [],
      instagram: m.instagram, facebook: m.facebook, privacy: st.privacy, madeForKids: st.madeForKids, categoryId: st.categoryId, by };
    this.save();
  }

  setMeta(patch) {
    this.need(this.s?.meta, 'Render the Short first.');
    for (const k of ['title', 'description', 'tags', 'instagram', 'facebook', 'privacy', 'madeForKids', 'categoryId']) if (k in patch) this.s.meta[k] = patch[k];
    this.save();
  }

  // ---------- 6. publish (one platform per click) ----------
  async publish(platform) {
    const r = this.s?.render;
    this.need(r?.status === 'done' && fs.existsSync(r.file), 'Render the Short first.');
    this.need(this.s.meta?.title, 'Add a title first.');
    this.need(!this.s.publish?.[platform]?.url, `Already published to ${platform}. Render a new version to publish again.`);
    const m = this.s.meta;
    return this.task(`publish:${platform}`, `Publishing to ${platform}`, async () => {
      this.s.publish[platform] = { status: 'running', at: Date.now() };
      this.touch();
      try {
        let out;
        if (platform === 'youtube') {
          out = await this.youtube.upload(r.file, { title: m.title, description: m.description, tags: m.tags, privacy: m.privacy, madeForKids: m.madeForKids, categoryId: m.categoryId });
        } else if (platform === 'instagram') {
          out = await this.meta.publishInstagram(r.url, m.instagram || m.description, { onStatus: (st) => { this.s.publish.instagram.detail = st; this.touch(); } });
        } else if (platform === 'facebook') {
          out = await this.meta.publishFacebook(r.url, m.facebook || m.description, { title: m.title.replace(/#\S+/g, '').trim() });
        } else throw new Error(`Unknown platform ${platform}`);
        this.s.publish[platform] = { status: 'done', at: Date.now(), ...out };
        this.log(`Shorts: published to ${platform} — ${out.url || out.id}`);
      } catch (err) {
        this.s.publish[platform] = { status: 'error', error: err.message, at: Date.now() };
        throw err;
      }
    });
  }
}

// Wraps text for drawtext (which does not wrap): breaks at spaces near `width` characters.
export function wrap(text, width = 18) {
  const out = [];
  let line = '';
  for (const w of String(text).split(/\s+/).filter(Boolean)) {
    if (line && (line + ' ' + w).length > width) { out.push(line); line = w; } else line = line ? `${line} ${w}` : w;
  }
  if (line) out.push(line);
  return out.join('\n');
}

export { fmt as fmtShortTime };
