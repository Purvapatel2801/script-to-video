const { contextBridge, ipcRenderer } = require('electron');

const invoke = async (channel, ...args) => {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};

const CHANNELS = [
  'app:state', 'project:create', 'project:open', 'script:load', 'script:claude', 'script:claude:cancel', 'script:claude:pick', 'song:upload', 'timing:verify', 'timing:apply', 'timing:dismiss',
  'scenes:load', 'scene:update', 'scan:images', 'scan:videos', 'chars:scan', 'char:add', 'char:update', 'char:sheet',
  'char:approve', 'char:element', 'char:hfelement', 'char:hfsave', 'chars:folder', 'image:generate', 'images:generate', 'image:qc', 'images:qc', 'image:approve', 'images:approve',
  'image:attempt', 'clip:generate', 'clips:generate', 'clip:qc', 'clips:qc', 'clip:approve', 'clip:attempt', 'overlays:set',
  'overlay:image', 'final:assemble', 'final:download', 'settings:save', 'apikey:save', 'servers:save', 'mcp:connect', 'mcp:signout',
  'mcp:credits', 'open:path', 'open:show',
];

contextBridge.exposeInMainWorld('studio', {
  call: (channel, ...args) => {
    if (!CHANNELS.includes(channel)) throw new Error(`Unknown channel ${channel}`);
    return invoke(channel, ...args);
  },
  on: (channel, fn) => {
    if (!['project:changed', 'log', 'status', 'toast'].includes(channel)) return;
    ipcRenderer.on(channel, (_e, payload) => fn(payload));
  },
});
