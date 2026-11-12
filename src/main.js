import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpHub } from './mcp.js';
import { Pipeline, STEPS, PIPELINE_DEFAULTS } from './pipeline.js';
import { ShortsStudio, SHORTS_DEFAULTS } from './shorts/studio.js';
import { Sandbox } from './sandbox.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let win;

// ---------- persistent config (OAuth tokens + API key encrypted with the OS keychain) ----------
const configPath = () => path.join(app.getPath('userData'), 'config.json');
let config = {};
function loadConfig() {
  try {
    const raw = fs.readFileSync(configPath());
    const json = safeStorage.isEncryptionAvailable() && raw[0] !== 0x7b ? safeStorage.decryptString(raw) : raw.toString('utf8');
    config = JSON.parse(json);
  } catch { config = {}; }
}
function saveConfig() {
  const json = JSON.stringify(config);
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(json) : json);
}
const store = {
  get: (k) => config[k],
  set: (k, v) => { config[k] = v; saveConfig(); },
};
const settings = () => ({ ...PIPELINE_DEFAULTS, batchConcurrency: 2, ...(config.settings || {}) });

// ---------- events ----------
function send(channel, payload) { win?.webContents.send(channel, payload); }
function log(msg) { send('log', `${new Date().toLocaleTimeString()}  ${msg}`); }

const hub = new McpHub({ store, openBrowser: (url) => shell.openExternal(url), log, getUrls: () => config.serverUrls });
const pipeline = new Pipeline({
  hub, log,
  getSettings: settings,
  getApiKey: () => config.anthropicApiKey || process.env.ANTHROPIC_API_KEY || '',
  emit: send,
});

// Shorts Studio: a separate workflow (own folders, settings and shorts:* channels) that turns a finished long
// video into a 9:16 Short and publishes it. It shares only the MCP connections and the Higgsfield sandbox.
const shortsSettings = () => ({ ...SHORTS_DEFAULTS, ...(config.shortsSettings || {}) });
const shorts = new ShortsStudio({
  hub, sandbox: new Sandbox(hub, log), store, log, emit: send,
  getSettings: shortsSettings, getMainSettings: settings,
  getApiKey: () => config.anthropicApiKey || process.env.ANTHROPIC_API_KEY || '',
  getRoot: () => shortsSettings().dir || path.join(app.getPath('documents'), 'S2V Shorts'),
  openBrowser: (url) => shell.openExternal(url),
});

// Long-running work runs in the background; failures surface as a log line + toast.
function background(promise) {
  promise.catch((err) => { log(`Error: ${err.message}`); send('toast', err.message); });
  return true;
}

// Runs a batch a few at a time (Settings → Parallel jobs). With `kind`, the waiting scenes show as "Queued".
async function runBatch(ids, fn, kind) {
  const queue = kind ? pipeline.enqueue(kind, ids) : [...ids];
  const worker = async () => {
    while (queue.length) {
      const id = queue.shift();
      if (kind && !pipeline.dequeue(kind, id)) continue;
      await fn(id).catch((e) => log(`Error: ${e.message}`));
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(settings().batchConcurrency || 2, queue.length) }, worker));
  } finally { if (kind) pipeline.clearQueue(kind); }
}

// ---------- Claude Doc → Markdown export bridge ----------
// The app can't read Claude Docs directly, so it opens the doc in the browser and waits for the
// person to export the tab as Markdown, then loads the new .md that lands in Downloads.
const CLAUDE_URL = /^https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9-]+/;
let bridgeTimer = null;

function stopBridge(status, extra = {}) {
  clearInterval(bridgeTimer);
  bridgeTimer = null;
  pipeline.bridge = pipeline.bridge && status ? { ...pipeline.bridge, status, ...extra } : null;
  pipeline.touch();
}

function startBridge(url, tab) {
  url = (url || '').trim();
  tab = (tab || '').trim();
  if (!CLAUDE_URL.test(url)) throw new Error('Paste a Claude doc link like https://claude.ai/code/artifact/…');
  if (!tab) throw new Error('Enter the tab name to import.');
  if (!pipeline.p) throw new Error('Create or open a video folder first.');
  const dir = app.getPath('downloads');
  const startedAt = Date.now();
  const words = tab.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const seen = new Map(); // file -> last size, to wait until the download has finished writing
  clearInterval(bridgeTimer);
  pipeline.bridge = { status: 'waiting', url, tab, dir, startedAt };
  pipeline.touch();
  shell.openExternal(url);
  log(`Opened ${url} — waiting for the "${tab}" tab to be exported as Markdown into ${dir}`);
  bridgeTimer = setInterval(() => {
    if (Date.now() - startedAt > 15 * 60_000) return stopBridge('timeout');
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => /\.(md|markdown)$/i.test(f)).map((f) => {
        const full = path.join(dir, f);
        const st = fs.statSync(full);
        return { f, full, size: st.size, mtime: st.mtimeMs };
      }).filter((x) => x.mtime > startedAt - 2000 && x.size > 0);
    } catch { return; }
    // Prefer a file named after the tab; otherwise the newest new .md.
    const score = (x) => words.filter((w) => x.f.toLowerCase().includes(w)).length;
    files.sort((a, b) => score(b) - score(a) || b.mtime - a.mtime);
    const hit = files[0];
    if (!hit) return;
    if (seen.get(hit.full) !== hit.size) { seen.set(hit.full, hit.size); return; } // still downloading
    try {
      pipeline.loadScript(hit.full, { type: 'claude', url, tab });
      stopBridge('done', { file: hit.full });
      log(`Imported "${tab}" from ${hit.f}`);
    } catch (err) {
      stopBridge('error', { error: err.message });
      send('toast', err.message);
    }
  }, 1500);
  return true;
}

async function pick(opts) {
  const r = await dialog.showOpenDialog(win, opts);
  return r.canceled ? null : r.filePaths[0];
}

// ---------- IPC ----------
function handle(name, fn) {
  ipcMain.handle(name, async (_e, ...args) => {
    try { return { ok: true, data: await fn(...args) }; } catch (err) { log(`Error: ${err.message}`); return { ok: false, error: err.message }; }
  });
}

function registerIpc() {
  const P = pipeline;
  handle('app:state', () => ({
    project: P.view(), settings: settings(), status: hub.status(), steps: STEPS,
    hasApiKey: !!(config.anthropicApiKey || process.env.ANTHROPIC_API_KEY), recent: config.recent || [],
  }));

  // 1. folder
  handle('project:create', async (name) => {
    const parent = await pick({ title: 'Choose where to create the episode folder', properties: ['openDirectory', 'createDirectory'] });
    if (!parent) return null;
    const p = P.createProject(parent, name || 'New Episode');
    rememberRecent(p.dir);
    return P.view();
  });
  handle('project:open', async (dir) => {
    dir ||= await pick({ title: 'Open an episode folder', properties: ['openDirectory'] });
    if (!dir) return null;
    P.openProject(dir);
    rememberRecent(dir);
    return P.view();
  });

  // 2–5. script, song, timing, scenes
  handle('script:load', async () => {
    const f = await pick({ title: 'Choose the video script', filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }], properties: ['openFile'] });
    return f && P.loadScript(f);
  });
  handle('script:claude', (url, tab) => startBridge(url, tab));
  handle('script:claude:cancel', () => stopBridge(null));
  handle('script:claude:pick', async () => {
    const b = pipeline.bridge;
    const f = await pick({ title: `Choose the exported "${b?.tab || ''}" Markdown file`, defaultPath: app.getPath('downloads'), filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }], properties: ['openFile'] });
    if (!f) return null;
    const p = P.loadScript(f, { type: 'claude', url: b?.url, tab: b?.tab });
    stopBridge('done', { file: f });
    return p;
  });
  handle('song:upload', async () => {
    const f = await pick({ title: 'Choose the song', filters: [{ name: 'Audio', extensions: ['mp3', 'wav', 'm4a'] }], properties: ['openFile'] });
    return f && background(P.uploadSong(f));
  });
  handle('timing:verify', () => background(P.verifyTiming()));
  handle('timing:apply', (ids) => P.applyTimings(ids));
  handle('timing:dismiss', (id) => P.dismissTiming(id));
  handle('scenes:load', () => P.loadScenes());
  handle('scene:update', (id, patch) => P.updateScene(id, patch));

  // 6, 11. scans
  handle('scan:images', () => P.scanImagePrompts());
  handle('scan:videos', () => P.scanVideoPrompts());

  // 7. characters
  handle('chars:scan', () => background(P.scanCharacters()));
  handle('char:add', (name) => P.addCharacter(name));
  handle('char:update', (id, patch) => P.updateCharacter(id, patch));
  handle('char:sheet', (id) => background(P.createSheet(id)));
  handle('char:approve', (id, v) => P.approveCharacter(id, v));
  handle('char:element', (id) => background(P.createElement(id)));
  handle('char:hfelement', (id, elementId) => background(P.pickHiggsElement(id, elementId)));
  handle('char:hfsave', (id) => background(P.saveHiggsElement(id)));
  handle('chars:folder', () => shell.openPath(P.sub('characters')));

  // 8–10. images
  handle('image:generate', (id) => background(P.generateImage(id)));
  handle('images:generate', (ids) => background(runBatch(ids, (id) => P.generateImage(id), 'image')));
  handle('image:qc', (id, fix) => background(P.imageQc(id, { fix })));
  handle('images:qc', (ids, fix) => background(runBatch(ids, (id) => P.imageQc(id, { fix }))));
  handle('image:approve', (id, v) => P.approveImage(id, v));
  handle('images:approve', (ids) => P.approveImages(ids));
  handle('image:attempt', (id, n) => P.useImageAttempt(id, n));

  // 12–14. clips
  handle('clip:generate', (id) => background(P.generateClip(id)));
  handle('clips:generate', (ids) => background(runBatch(ids, (id) => P.generateClip(id), 'clip')));
  handle('clip:qc', (id, fix) => background(P.clipQc(id, { fix })));
  handle('clips:qc', (ids, fix) => background(runBatch(ids, (id) => P.clipQc(id, { fix }))));
  handle('clip:approve', (id, v) => P.approveClip(id, v));
  handle('clip:attempt', (id, n) => P.useClipAttempt(id, n));

  // 15. overlays + final
  handle('overlays:set', (list) => P.setOverlays(list));
  handle('overlays:reload', () => P.reloadOverlays());
  handle('final:metadata', () => P.assemblyMetadata());
  handle('spell:ok', (word) => { try { win?.webContents.session.addWordToSpellCheckerDictionary(word); } catch {} return P.addSpellOk(word); });
  handle('overlay:image', async () => {
    const f = await pick({ title: 'Choose a logo / image overlay', filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg'] }], properties: ['openFile'] });
    return f && P.addOverlayImage(f);
  });
  handle('final:assemble', (force) => background(P.assemble({ force })));
  handle('final:download', async () => {
    const f = P.p?.final;
    if (!f?.file) throw new Error('Render the final video first (step 15).');
    const r = await dialog.showSaveDialog(win, {
      title: 'Download final video',
      defaultPath: path.join(app.getPath('downloads'), path.basename(f.file)),
      filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
    });
    if (r.canceled || !r.filePath) return null;
    const dest = P.saveFinalCopy(r.filePath);
    shell.showItemInFolder(dest);
    return dest;
  });

  // settings + connections
  handle('settings:save', (patch) => { config.settings = { ...settings(), ...patch }; saveConfig(); return config.settings; });
  handle('apikey:save', (key) => { config.anthropicApiKey = (key || '').trim(); saveConfig(); return !!config.anthropicApiKey; });
  handle('servers:save', async (urls) => {
    config.serverUrls = urls;
    saveConfig();
    await hub.disconnect('higgsfield');
    await hub.disconnect('kling');
    return hub.status();
  });
  handle('mcp:connect', async (key) => { await hub.connect(key); return hub.status(); });
  handle('mcp:signout', async (key) => { await hub.disconnect(key, { signOut: true }); return hub.status(); });
  handle('mcp:credits', async () => {
    const out = {};
    for (const [key, tool] of [['higgsfield', 'balance'], ['kling', 'query_membership_and_credits']]) {
      if (!hub.clients[key]) continue;
      try { out[key] = await hub.call(key, tool, {}); } catch (e) { out[key] = { error: e.message }; }
    }
    return out;
  });
  // ---------- Shorts Studio ----------
  handle('shorts:state', () => ({ ...shorts.view(), list: shorts.list() }));
  handle('shorts:create', (name) => shorts.create(name));
  handle('shorts:open', (dir) => shorts.open(dir));
  handle('shorts:source:file', async () => {
    const f = await pick({ title: 'Choose the long video (16:9 MP4)', filters: [{ name: 'Video', extensions: ['mp4', 'mov', 'm4v'] }], properties: ['openFile'] });
    return f && background(shorts.setSourceFile(f));
  });
  handle('shorts:create:script', (name) => shorts.createFromScript(name));
  handle('shorts:script:file', async () => {
    const f = await pick({ title: 'Choose the Short’s script (.md)', filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }], properties: ['openFile'] });
    return f && background(shorts.loadScriptFile(f));
  });
  handle('shorts:script:song', async () => {
    const f = await pick({ title: 'Choose a song (optional)', filters: [{ name: 'Audio', extensions: ['mp3', 'wav', 'm4a'] }], properties: ['openFile'] });
    return f && background(shorts.epCall('uploadSong', [f]));
  });
  handle('shorts:ep', (method, ...args) => (/^(generate|createSheet|scanCharacters|imageQc|clipQc|uploadSong)/.test(method) ? background(shorts.epCall(method, args)) : shorts.epCall(method, args)));
  handle('shorts:script:assemble', (force) => background(shorts.assembleScript({ force: !!force })));
  handle('shorts:source:youtube', (url, info) => background(shorts.setSourceYouTube(url, info || {})));
  handle('shorts:myvideos', () => shorts.youtube.myVideos(30));
  handle('shorts:analyze', () => background(shorts.analyze()));
  handle('shorts:pick', (sel) => shorts.pick(sel));
  handle('shorts:style', (patch) => shorts.setStyle(patch));
  handle('shorts:render', () => background(shorts.render()));
  handle('shorts:meta:write', (useClaude) => shorts.writeMeta({ useClaude }));
  handle('shorts:meta:set', (patch) => shorts.setMeta(patch));
  handle('shorts:publish', (platform) => background(shorts.publish(platform)));
  handle('shorts:settings:save', (patch) => { config.shortsSettings = { ...(config.shortsSettings || {}), ...patch }; saveConfig(); return shortsSettings(); });
  handle('shorts:folder', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] }); return r.canceled ? null : r.filePaths[0]; });
  handle('shorts:logo', async () => pick({ title: 'Choose a logo (PNG)', filters: [{ name: 'Images', extensions: ['png'] }], properties: ['openFile'] }));
  handle('shorts:youtube:client', (clientId, clientSecret) => { store.set('shorts:google', { ...(store.get('shorts:google') || {}), clientId: clientId?.trim(), ...(clientSecret ? { clientSecret: clientSecret.trim() } : {}) }); return shorts.view(); });
  handle('shorts:youtube:connect', async () => { await shorts.youtube.signIn(); return shorts.view(); });
  handle('shorts:youtube:signout', () => { shorts.youtube.signOut(); return shorts.view(); });
  handle('shorts:meta:connect', async (token, pageId) => { await shorts.meta.connect(token?.trim(), pageId); return shorts.view(); });
  handle('shorts:meta:signout', () => { shorts.meta.signOut(); return shorts.view(); });
  handle('shorts:vidiq:connect', async () => { await hub.connect('vidiq'); return shorts.view(); });
  handle('open:path', (p) => shell.openPath(p));
  handle('open:show', (p) => shell.showItemInFolder(p));
}

function rememberRecent(dir) {
  config.recent = [dir, ...(config.recent || []).filter((d) => d !== dir)].slice(0, 8);
  saveConfig();
}

// ---------- window ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 920, minWidth: 1080, minHeight: 680,
    title: 'Script to Video Studio',
    backgroundColor: '#14161a',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  try { win.webContents.session.setSpellCheckerLanguages(['en-US']); } catch { /* the OS spell checker picks the language */ }
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

app.whenReady().then(() => {
  loadConfig();
  registerIpc();
  createWindow();
  for (const key of ['higgsfield', 'kling']) {
    if (store.get(`oauth:${key}`)?.tokens) hub.connect(key).then(() => send('status', hub.status())).catch((e) => log(`${key}: ${e.message}`));
  }
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
