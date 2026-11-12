const { contextBridge, ipcRenderer, webFrame } = require('electron');

const invoke = async (channel, ...args) => {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};

const CHANNELS = [
  'app:state', 'project:create', 'project:open', 'script:load', 'script:claude', 'script:claude:cancel', 'script:claude:pick', 'song:upload', 'timing:verify', 'timing:apply', 'timing:dismiss',
  'scenes:load', 'scene:update', 'scan:images', 'scan:videos', 'chars:scan', 'char:add', 'char:update', 'char:sheet',
  'char:approve', 'char:element', 'char:hfelement', 'char:hfsave', 'chars:folder', 'image:generate', 'images:generate', 'image:qc', 'images:qc', 'image:approve', 'images:approve',
  'image:attempt', 'clip:generate', 'clips:generate', 'clip:qc', 'clips:qc', 'clip:approve', 'clip:attempt', 'overlays:set', 'overlays:reload', 'final:metadata',
  'overlay:image', 'final:assemble', 'final:download', 'settings:save', 'apikey:save', 'servers:save', 'mcp:connect', 'mcp:signout',
  'mcp:credits', 'open:path', 'open:show', 'spell:ok',
  'shorts:state', 'shorts:create', 'shorts:create:script', 'shorts:script:file', 'shorts:script:song', 'shorts:ep', 'shorts:script:assemble', 'shorts:open', 'shorts:source:file', 'shorts:source:youtube', 'shorts:myvideos', 'shorts:analyze', 'shorts:pick',
  'shorts:style', 'shorts:render', 'shorts:meta:write', 'shorts:meta:set', 'shorts:publish', 'shorts:settings:save', 'shorts:folder', 'shorts:logo',
  'shorts:youtube:client', 'shorts:youtube:connect', 'shorts:youtube:signout', 'shorts:meta:connect', 'shorts:meta:signout', 'shorts:vidiq:connect',
];

// Electron's built-in spell checker (the system dictionary on Windows) for overlay captions.
contextBridge.exposeInMainWorld('spell', {
  misspelled: (words) => words.filter((w) => { try { return webFrame.isWordMisspelled(w); } catch { return false; } }),
});

contextBridge.exposeInMainWorld('studio', {
  call: (channel, ...args) => {
    if (!CHANNELS.includes(channel)) throw new Error(`Unknown channel ${channel}`);
    return invoke(channel, ...args);
  },
  on: (channel, fn) => {
    if (!['project:changed', 'shorts:changed', 'log', 'status', 'toast'].includes(channel)) return;
    ipcRenderer.on(channel, (_e, payload) => fn(payload));
  },
});
