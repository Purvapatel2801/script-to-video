/* global studio */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// Tiny element builder: h('div.card', {onclick}, child, 'text', ...)
function kv(...items) { return h('div.kv', items.map((x) => (x instanceof Node ? x : h('span', String(x))))); }

function h(tag, attrs, ...kids) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.classList.add(...String(v).split(/\s+/).filter(Boolean));
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}

let S = { project: null, settings: {}, status: {}, steps: [], hasApiKey: false, recent: [] };
let current = 'folder';
let pendingRender = false;

const fileUrl = (p) => 'file://' + (p.startsWith('/') ? '' : '/') + encodeURI(p.replace(/\\/g, '/')).replace(/#/g, '%23');
const call = async (ch, ...a) => { try { return await studio.call(ch, ...a); } catch (e) { toast(e.message); throw e; } };
const P = () => S.project;
const sceneLabel = (n) => (/^\d/.test(String(n ?? '')) ? `Scene ${n}` : String(n ?? '?')); // "Scene 8A", "Intro A"

const claudeQc = () => S.settings.qcMode === 'claude';
const CLIP_MODEL_LABELS = { 'kling-video-v4_0': 'Kling 4.0', 'kling-video-v3_0': 'Kling 3.0', 'kling-video-v3_0_omni': 'Kling 3.0 Omni', seedance_2_5: 'Higgsfield Seedance 2.5' };
const clipModelLabel = (m) => CLIP_MODEL_LABELS[m] || m || 'Kling';
const fmt = (sec) => (sec == null ? '—' : `${Math.floor(sec / 60)}:${(sec % 60).toFixed(1).padStart(4, '0')}`);
const busy = (key) => !!P()?.busy?.[key];

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.add('hidden'), 7000);
}

async function refresh() {
  S = await studio.call('app:state');
  render();
}

function render() {
  const ae = document.activeElement;
  if (ae && $('#panel').contains(ae) && /INPUT|TEXTAREA|SELECT/.test(ae.tagName)) { pendingRender = true; renderChrome(); return; }
  pendingRender = false;
  renderChrome();
  const scroll = $('#panel').scrollTop;
  renderPass++;
  // Shorts Studio (renderer/shorts.js) is a separate screen with its own state; the episode steps are untouched.
  if (typeof SH !== 'undefined' && SH.on) {
    const clean = (a) => a.flat(Infinity).filter((x) => x != null && x !== false && x !== '');
    $('#stepper').replaceChildren(...clean(shortsNav()));
    $('#panel').replaceChildren(...clean(shortsView()));
    $('#panel').scrollTop = scroll;
    return;
  }
  if (mediaCache.size > 400) mediaCache.clear();
  const nodes = (VIEWS[current] || VIEWS.folder)().flat(Infinity).filter((x) => x != null && x !== false && x !== '' && x !== 0);
  $('#panel').replaceChildren(...nodes);
  $('#panel').scrollTop = scroll;
}
document.addEventListener('focusout', () => setTimeout(() => { if (pendingRender) render(); }, 50));

function renderChrome() {
  const p = P();
  $('#episode').textContent = p ? `${p.name} — ${p.dir}` : 'No episode open';
  for (const el of $$('.conn[data-key]')) {
    const s = S.status?.[el.dataset.key] || {};
    el.classList.toggle('connected', !!s.connected);
    const b = $('.conn-btn', el);
    if (!el.classList.contains('connecting')) {
      b.textContent = s.connected ? 'Connected' : s.signedIn ? 'Reconnect' : 'Connect';
      b.disabled = !!s.connected;
    }
  }
  const claudeQc = S.settings.qcMode === 'claude';
  $('#qc-chip').classList.toggle('connected', !claudeQc || !!S.hasApiKey);
  $('#qc-chip').lastChild.textContent = claudeQc ? 'AI QC' : 'Tech QC';
  $('#qc-chip').title = !claudeQc ? 'QC mode: Technical only (free) — change in Settings' : S.hasApiKey ? 'QC mode: Claude — Anthropic API key set' : 'QC mode: Claude — add an Anthropic API key in Settings';
  const steps = p?.steps || { folder: 'ready' };
  $('#stepper').replaceChildren(...S.steps.map((st, i) => h(`button.step.s-${steps[st.key] || 'blocked'}${current === st.key ? '.active' : ''}`,
    { onclick: () => { current = st.key; render(); } },
    h('span.n', steps[st.key] === 'done' ? '✓' : i + 1), h('span', st.title), h('span.st'))));
  const b = Object.values(p?.busy || {});
  $('#busy').textContent = b.length ? `⏳ ${b.slice(0, 3).join(' · ')}${b.length > 3 ? ` +${b.length - 3}` : ''}` : '';
}

const header = (title, lead) => [h('h1', title), lead && h('p.lead', lead)];
const needProject = () => (!P() ? [h('div.empty', 'Create or open an episode folder first (step 1).')] : null);
const needScenes = () => needProject() || (!P().scenesLoadedAt ? [h('div.empty', 'Load the scenes first (step 5).')] : null);
// The panel is rebuilt whenever the project changes (e.g. every progress tick of another clip). Re-using the same
// <video>/<img> element for the same file keeps playback position and avoids reloading/flicker.
// Clip-model switches in Settings: Kling 4.0 and Seedance 2.5 have no multi-shot option, so it shows off (and
// greyed); clip audio is off by default for every model (Kling 4.0 has no audio switch — its clips play muted
// in the app and the song replaces their sound in the final video). Kling 3.0's own choice is kept.
const CLIP_CAPS = { 'kling-video-v3_0': { multiShot: true, audio: true }, 'kling-video-v3_0_omni': { multiShot: true, audio: true },
  'kling-video-v4_0': { multiShot: false, audio: false }, seedance_2_5: { multiShot: false, audio: true } };
function syncClipModelOptions(fromSaved = false) {
  const f = $('#settings form').elements;
  const caps = CLIP_CAPS[f.clipModel.value] || CLIP_CAPS['kling-video-v3_0'];
  for (const [k, ok] of [['multiShot', caps.multiShot], ['clipAudio', caps.audio]]) {
    const box = f[k];
    if (fromSaved || box.dataset.saved == null) box.dataset.saved = box.checked ? '1' : '';
    box.disabled = !ok;
    box.checked = ok ? box.dataset.saved === '1' : false;
    box.parentElement.classList.toggle('muted', !ok);
    box.parentElement.title = ok ? '' : `Not available on ${clipModelLabel(f.clipModel.value)} — off`;
  }
}
document.addEventListener('change', (e) => {
  const f = $('#settings form')?.elements;
  if (!f) return;
  if (e.target === f.clipModel) syncClipModelOptions();
  else if ((e.target === f.multiShot || e.target === f.clipAudio) && !e.target.disabled) e.target.dataset.saved = e.target.checked ? '1' : '';
});

// Step 15 options: render here, or export the metadata for assembling in a Claude chat.
const asm = { mode: 'render', data: null };
const copyText = async (text, what) => {
  try { await navigator.clipboard.writeText(text); }
  catch { const t = h('textarea', { value: text }); document.body.append(t); t.select(); document.execCommand('copy'); t.remove(); }
  toast(`${what} copied — paste it into Claude.`);
};
const metaView = (d) => {
  if (!d) return h('div.small.muted', 'Loading…');
  return [
    d.missing.length ? h('div.box.warn', `⚠ Not approved or no generation ID: scenes ${d.missing.join(', ')}. Approve their clips in Step 14 (clips made before this update may have no saved ID — regenerate or look them up in Kling/Higgsfield).`) : h('div.small.ok', `✓ ${d.rows.length} approved clips with generation IDs`),
    h('div.toolbar',
      h('button.primary', { onclick: () => copyText(d.text, 'Assembly brief') }, 'Copy all for Claude'),
      h('button', { onclick: () => copyText(d.ids, 'Scene → generation ID list') }, 'Copy IDs only'),
      h('button', { onclick: async () => { asm.data = await call('final:metadata'); render(); } }, 'Refresh'),
      h('button', { onclick: () => call('open:show', d.file) }, 'Show .md file'),
      h('span.small.muted', d.file)),
    h('div.box', h('table', h('tr', ...['#', 'Scene', 'Name', 'Start', 'End', 'Length', 'Generation ID', 'Version', 'Lyric at', ''].map((x) => h('th', x))),
      d.rows.map((r, i) => h('tr', h('td', String(i + 1)), h('td', r.scene), h('td', r.name), h('td', fmt(r.start)), h('td', fmt(r.end)), h('td', r.length != null ? `${r.length}s` : '?'),
        h('td', r.jobId ? [h('code', r.jobId), h('span.small.muted', ` ${r.provider === 'higgsfield' ? 'Higgsfield' : 'Kling'}`)] : h('span.warn', '—')), h('td', r.version ? `v${r.version}` : '—'), h('td', r.lyricAt != null ? fmt(r.lyricAt) : '—'),
        h('td', r.approved ? h('span.ok', 'approved') : h('span.warn', 'not approved')))))),
    h('details', h('summary', 'Preview the text that will be copied'), h('textarea.tall', { value: d.text, readonly: true })),
  ];
};
// Only one clip plays at a time: starting one pauses the others.
document.addEventListener('play', (e) => {
  for (const v of document.querySelectorAll('video')) if (v !== e.target && !v.paused) v.pause();
}, true);
const mediaCache = new Map();
let renderPass = 0;
const keep = (key, make) => {
  const hit = mediaCache.get(key);
  if (hit && hit.pass !== renderPass) { hit.pass = renderPass; return hit.el; }
  if (hit) return make(); // same file twice on one screen: give the second its own element
  const el = make();
  mediaCache.set(key, { el, pass: renderPass });
  return el;
};
const img = (file, alt = '') => keep(`img|${current}|${file}`, () => h('img', { src: fileUrl(file), alt, onclick: () => lightbox(file) }));
const vid = (file) => keep(`vid|${current}|${file}`, () => { const v = h('video', { src: fileUrl(file), controls: true, loop: true, preload: 'metadata' }); if (current !== 'final' && current !== 'preview' && !S.settings.clipAudio) v.muted = true; return v; });
function lightbox(file) {
  const lb = h('div.lightbox', { onclick: () => lb.remove() }, h('img', { src: fileUrl(file) }));
  document.body.append(lb);
}
// Elapsed time as mm:ss; every .timer[data-since] on screen ticks once a second.
const mmss = (sec) => `${String(Math.floor(Math.max(0, sec) / 60)).padStart(2, '0')}:${String(Math.floor(Math.max(0, sec) % 60)).padStart(2, '0')}`;
const timer = (since, cls = '') => h(`span.timer${cls}`, { 'data-since': since || Date.now() }, mmss((Date.now() - (since || Date.now())) / 1000));
setInterval(() => { for (const el of document.querySelectorAll('.timer[data-since]')) el.textContent = mmss((Date.now() - Number(el.dataset.since)) / 1000); }, 1000);
// Big ⏱ mm:ss shown in the picture area while an image/clip/sheet is being made.
const generatingBox = (job, what) => h('div.generating', h('div', '⏱ ', timer(job?.at, '.big')), h('div.small', `Generating ${what}${job?.attempt ? ` v${job.attempt}` : ''}${job?.detail ? ` — ${job.detail}` : ''}…`));
// "Edit prompt & regenerate": an inline editor under a finished image/clip. Drafts survive re-renders.
const editing = new Map(); // key → draft text
const editToggle = (key, prompt) => h('button', { onclick: () => { editing.has(key) ? editing.delete(key) : editing.set(key, prompt || ''); render(); } }, editing.has(key) ? 'Close editor' : 'Edit prompt & regenerate');
const editPanel = (key, { label, onRun, credits }) => {
  if (!editing.has(key)) return null;
  const ta = h('textarea.tall', { value: editing.get(key), oninput: (e) => editing.set(key, e.target.value) });
  return h('div.box.edit', h('div.small.muted', label), ta,
    // mousedown + preventDefault: the textarea keeps focus, so a pending re-render can't swap the button mid-click.
    h('div.row', h('button.primary', { onmousedown: (e) => e.preventDefault(), onclick: async () => {
      const text = ta.value.trim();
      if (!text) return toast('The prompt is empty.');
      if (!confirm(`Regenerate with the edited prompt? This uses ${credits} credits.`)) return;
      editing.delete(key);
      await onRun(text);
    } }, 'Regenerate with this prompt'), h('button', { onmousedown: (e) => e.preventDefault(), onclick: () => { editing.delete(key); render(); } }, 'Cancel')));
};
const queuedLine = (q, what) => h('span.status.running', `⏳ Queued #${q.pos || '?'} — the ${what} starts when a slot is free (waiting `, timer(q.at), ')');
const statusLine = (job, what, queued) => {
  if (queued && job?.status !== 'running') return queuedLine(queued, what);
  if (!job) return h('span.status', `No ${what} yet`);
  if (job.status === 'running') return h('span.status.running', '⏱ ', timer(job.at), ` · Generating ${what}${job.attempt ? ` v${job.attempt}` : ''}${job.detail ? ` (${job.detail})` : ''}…`);
  if (job.status === 'error' || job.status === 'interrupted') return h('span.status.error', job.error || job.status);
  return h('span.status.done', `${what} v${job.attempt || 1} ready${job.model && CLIP_MODEL_LABELS[job.model] ? ` · ${clipModelLabel(job.model)}` : ''}${job.took != null ? ` · took ${mmss(job.took)}` : ''}`);
};
const lintList = (items = []) => items.length ? h('ul.lint', items.map((l) => h(`li.${l.level}`, l.msg))) : h('div.small.ok', '✓ No problems found');
// Step 11 warnings with an Ignore / Un-ignore button for ones the script means on purpose.
const videoLint = (s) => {
  const items = s.lint?.video || [];
  if (!items.length) return h('div.small.ok', '✓ No problems found');
  const toggle = (id) => {
    const cur = new Set(s.lintIgnore || []);
    cur.has(id) ? cur.delete(id) : cur.add(id);
    call('scene:update', s.id, { lintIgnore: [...cur] });
  };
  return h('ul.lint', items.map((l) => h(`li.${l.ignored ? 'info.muted' : l.level}`, l.ignored ? `Ignored: ${l.msg}` : l.msg,
    l.id ? [' ', h('button.link', { onclick: () => toggle(l.id) }, l.ignored ? 'Un-ignore' : 'Ignore (it\'s fine)')] : null)));
};
const qcPill = (job) => {
  if (!job) return null;
  if (job.qcStatus === 'running') return h('span.pill.run', `QC… ${job.qcStep || ''}`);
  if (job.qcStatus === 'error') return h('span.pill.err', 'QC error');
  if (!job.qc) return h('span.pill', 'Not checked');
  const tech = job.qc.mode === 'technical' || job.qc.tech === true;
  return h(`span.pill.${job.qc.pass ? 'ok' : 'err'}`, tech ? `Tech ${job.qc.pass ? 'pass' : 'fail'}` : `${job.qc.pass ? 'QC pass' : 'QC fail'} · ${job.qc.score}`);
};
const issues = (qc) => qc?.issues?.length ? h('ul.issues', qc.issues.map((i) => h(`li.${i.severity}`, `[${i.severity}] ${i.frame ? `${i.frame} — ` : ''}${i.description}`))) : null;
const sceneTitle = (s, right) => h('header', h('h3', h('span.num', `${sceneLabel(s.number)}`), ` — ${s.name}`), h('span.right.muted', right ?? `${s.timecode || ''} · ${s.duration ?? '?'}s`));
// Card body for a scene with "Start image: … Scene 8A" (no image of its own).
const reuseNote = (s) => s.startMode === 'lastFrame'
  ? `Starts from the last frame of ${sceneLabel(s.sourceNumber || s.startImage.from)}'s clip — no image of its own.`
  : `Clip starts from ${sceneLabel(s.rootNumber || s.startImage?.from)}'s image (the same image) — no image of its own.`;
const reuseCard = (s, extra) => h('div.card.reuse',
  sceneTitle(s, h('span.pill.nowrap', `↳ ${sceneLabel(s.rootNumber || s.sourceNumber || s.startImage.from)}${s.startImage.inferred ? ' (auto)' : ''}`)),
  h('div.media', s.sourceImage ? img(s.sourceImage) : `${sceneLabel(s.rootNumber || s.startImage.from)} has no image yet`),
  h('div.small.run', reuseNote(s)),
  s.startImage.note && h('div.small.muted', `Script: “${s.startImage.note}”`),
  extra);
const charName = (id) => P().characters.find((c) => c.id === id)?.name || id;

// ---------------------------------------------------------------- views
const VIEWS = {
  folder() {
    const p = P();
    const name = h('input', { placeholder: 'Episode name, e.g. Ep70 Fruit Colors Song', value: '' });
    return [
      ...header('1 · Create the video folder', 'Every episode gets its own folder. All files, approvals and QC reports are saved there, so you can close the app and continue later.'),
      h('div.box', h('div.row', name, h('button.primary', { onclick: async () => { await call('project:create', name.value.trim() || 'New Episode'); current = 'script'; refresh(); } }, 'Create folder…'),
        h('span.muted', 'or'), h('button', { onclick: async () => { if (await call('project:open')) { refresh(); } } }, 'Open existing episode folder…'))),
      S.recent?.length ? h('div.box', h('div.muted.small', 'Recent'), ...S.recent.map((d) => h('div', h('button.link', { onclick: async () => { await call('project:open', d); refresh(); } }, d)))) : null,
      p && h('div.box', kv( 'Folder', h('span', p.dir, ' ', h('button.link', { onclick: () => call('open:path', p.dir) }, 'Open')),
        'Subfolders', h('span.muted', 'script · audio · characters · images · clips · qc · overlays · final'))),
    ];
  },

  script() {
    const p = P();
    if (!p) return needProject();
    const sc = p.script;
    const br = p.bridge;
    const prev = p.claudeSource || {};
    const url = h('input.wfull', { placeholder: 'https://claude.ai/code/artifact/…', value: br?.url || prev.url || '' });
    const tab = h('input.wfull', { placeholder: 'Tab name, e.g. Episode 70 — Fruit Colors Song', value: br?.tab || prev.tab || '' });
    const waiting = br?.status === 'waiting';
    const src = sc?.source;
    return [
      ...header('2 · Load the script', 'Choose where the episode script comes from. Scenes, cast, style locks, lyric lines (Final Cut Timing table) and on-screen text are read from it.'),
      h('div.options',
        h('div.box.option',
          h('h3', 'Option 1 · Markdown file'),
          h('p.small.muted', 'A .md script saved on this computer.'),
          h('button.primary', { disabled: waiting, onclick: async () => { if (await call('script:load')) current = 'song'; refresh(); } }, 'Choose .md file…')),
        h('div.box.option',
          h('h3', 'Option 2 · Claude doc link + tab name'),
          h('label.small.muted', 'Claude doc link'), url,
          h('label.small.muted', 'Tab name'), tab,
          waiting
            ? [h('div.bridge',
                h('div.status.running', `Waiting for the export in ${br.dir}…`),
                h('ol.small',
                  h('li', 'The doc opened in your browser. Click the tab ', h('b', `“${br.tab}”`), '.'),
                  h('li', 'Click the doc\'s name at the top → ', h('b', 'Export'), ' → ', h('b', 'Markdown'), '.'),
                  h('li', 'Save it to your Downloads folder — the app loads it automatically.'))),
              h('div.row', h('button', { onclick: () => call('script:claude:pick') }, 'Choose the downloaded file…'),
                h('button.link', { onclick: () => call('script:claude:cancel') }, 'Cancel'))]
            : h('div.row', h('button.primary', { onclick: () => call('script:claude', url.value, tab.value) }, prev.url ? 'Open doc & re-import' : 'Open doc & import')),
          br?.status === 'timeout' && h('div.status.error', 'Stopped waiting after 15 minutes — click import again, or choose the downloaded file.'),
          br?.status === 'error' && h('div.status.error', br.error))),
      sc && h('div.box', kv(
        'Source', src?.type === 'claude' ? h('span', 'Claude doc · tab ', h('b', `“${src.tab}”`), ' ', h('button.link', { onclick: () => call('script:claude', src.url, src.tab) }, 'Re-import')) : 'Markdown file',
        'Title', sc.title, 'Saved as', sc.file,
        'Scenes found', String(p.draftScenes.length),
        'Cast', p.cast.map((c) => c.name).join(', ') || h('span.warn', 'No cast table found — add characters in step 7'),
        'Lyric anchors', `${p.draftScenes.filter((s) => s.lyrics).length} of ${p.draftScenes.length} scenes`,
        'Scene Style Lock', sc.sceneStyleLock || h('span.muted', 'not found'),
        'Character Style Lock', sc.charStyleLock || h('span.muted', 'not found'),
        'Shared negative', sc.sharedNegative || h('span.muted', 'not found'),
        'Overlays from script', String(p.overlays.length))),
    ];
  },

  song() {
    const p = P();
    if (!p) return needProject();
    const s = p.song;
    return [
      ...header('3 · Upload the song (MP3)', 'The rendered song is copied into the audio folder and uploaded to Higgsfield storage so the cloud sandbox can measure it and use it in the final mix.'),
      h('div.toolbar', h('button.primary', { disabled: !p.script || busy('song'), onclick: () => call('song:upload') }, s ? 'Replace song…' : 'Upload MP3…'),
        busy('song') && h('span.status.running', 'Uploading…')),
      s && h('div.box', kv( 'File', s.file, 'Status', s.url ? h('span.ok', 'Uploaded') : h('span.run', s.status || '…'),
        'Duration', s.duration ? `${s.duration}s` : h('span.muted', 'measured in step 4')),
      h('audio', { src: fileUrl(s.file), controls: true, class: 'wfull mt' })),
    ];
  },

  timing() {
    const p = P();
    if (!p) return needProject();
    const t = p.timing;
    const props = t?.proposals || [];
    const pending = props.filter((x) => (x.changed || x.tooLong) && !x.applied && !x.dismissed);
    const apply = (list) => {
      const msg = `Apply ${list.length} timing suggestion${list.length > 1 ? 's' : ''}?\n\n${list.map((x) => x.summary).join('\n\n')}\n\n`
        + `This updates the scene timecodes, SHOT windows and Duration lines in the image/video prompts, splits scenes longer than ${/v4_0|seedance/.test(S.settings.clipModel) ? 30 : 15}s (the ${clipModelLabel(S.settings.clipModel)} clip limit), `
        + `and saves the changes into the script .md (a backup copy is kept).`;
      if (confirm(msg)) call('timing:apply', list.map((x) => x.id)).then(refresh);
    };
    const status = (x) => {
      if (x.applied) return h('span.ok.small', x.splitInto ? `✓ applied · split into ${x.splitInto.join(' + ')}` : '✓ applied');
      if (x.dismissed) return h('span.muted.small', 'kept script timing');
      if (!x.changed && !x.tooLong) return h('span.ok.small', 'matches');
      return h('div.row',
        h('button.primary', { onclick: () => apply([x]) }, x.tooLong ? 'Split & apply' : 'Apply'),
        h('button.link', { onclick: () => call('timing:dismiss', x.id) }, 'Keep script'));
    };
    return [
      ...header('4 · Verify song vs. script timings', 'The song is transcribed word by word in the Higgsfield sandbox. Each scene\'s lyric line is found in the real audio and compared with the script. Every suggestion asks before it is applied; applying updates the prompts and the script .md.'),
      h('div.toolbar',
        h('button.primary', { disabled: !p.song?.url || busy('timing'), onclick: () => call('timing:verify') }, t?.verifiedAt ? 'Re-run verification' : 'Verify timings'),
        t?.status === 'running' && h('span.status.running', `Working: ${t.step}…`),
        pending.length ? h('button', { onclick: () => apply(pending) }, `Apply all suggestions (${pending.length})`) : null),
      t?.verifiedAt && h('div.box', kv(
        'Song length', `${t.songDuration}s`, 'Script plans', `${t.scriptEnd}s`,
        'Difference', h(Math.abs(t.songDuration - t.scriptEnd) > 1 ? 'span.warn' : 'span.ok', `${(t.songDuration - t.scriptEnd).toFixed(1)}s`),
        'Words recognised', String(p.song.words ?? 0))),
      t?.lastApply && h('div.box.small', h('span.ok', `✓ Script .md updated (${t.lastApply.done.join(', ')})`), h('div.muted', `Backup of the original: ${t.lastApply.backup}`),
        t.lastApply.errors?.length ? h('div.err', t.lastApply.errors.join(' · ')) : null),
      props.length && h('div.box', h('table',
        h('tr', h('th', 'Scene'), h('th', 'Lyric anchor'), h('th', 'Script'), h('th', 'Song'), h('th', 'Suggestion'), h('th', '')),
        props.map((x) => {
          const sc = p.draftScenes.find((d) => d.id === x.id);
          const d = x.old ? x.new.start - x.old.start : null;
          return h('tr',
            h('td', `${x.number}`), h('td.small', (sc || {}).lyrics || h('span.muted', '—')),
            h('td', x.old ? `${fmt(x.old.start)}–${fmt(x.old.end)} (${x.old.duration.toFixed(1)}s)` : '—'),
            h('td', `${fmt(x.new.start)}–${fmt(x.new.end)} (${x.new.duration.toFixed(1)}s)`,
              d != null && Math.abs(d) > 0.3 ? h('div.small.warn', `start ${d >= 0 ? '+' : ''}${d.toFixed(1)}s`) : null,
              h('div.small.muted', `${x.method}${x.confidence < 1 ? ` (${Math.round(x.confidence * 100)}%)` : ''}`)),
            h('td.small', (x.changed || x.tooLong) ? h('pre.suggest', x.summary || '') : h('span.muted', 'no change')),
            h('td', status(x)));
        }))),
      t?.transcriptPreview?.length && h('details.box', h('summary', 'Transcript (first lines)'), h('div.small', t.transcriptPreview.map(([txt, a]) => h('div', h('span.muted', `${fmt(a)}  `), txt)))),
    ];
  },

  scenes() {
    const p = P();
    if (!p) return needProject();
    const list = p.scenesLoadedAt ? p.scenes : p.draftScenes;
    return [
      ...header('5 · Load scenes', 'Locks the scene list (with any timing fixes) for production. Re-loading keeps images and clips already made for unchanged scenes.'),
      h('div.toolbar', h('button.primary', { disabled: !p.draftScenes.length, onclick: async () => { await call('scenes:load'); current = 'imagePrompts'; refresh(); } }, p.scenesLoadedAt ? 'Reload scenes' : 'Load scenes'),
        p.timing?.proposals?.some((x) => (x.changed || x.tooLong) && !x.applied && !x.dismissed) && h('span.warn', 'Some timing suggestions from step 4 are not applied yet.')),
      h('div.box', h('table', h('tr', h('th', '#'), h('th', 'Scene'), h('th', 'Time'), h('th', 'Clip'), h('th', 'Characters'), h('th', 'Lyrics')),
        list.map((s) => h('tr', h('td', s.number), h('td', s.name), h('td', s.timecode || '—'), h('td', `${s.duration ?? '?'}s`),
          h('td', (s.characters || []).map(charName).join(', ') || h('span.muted', '—')), h('td.small', s.lyrics || h('span.muted', '—')))))),
    ];
  },

  imagePrompts() {
    const p = P();
    return needScenes() || [
      ...header('6 · Scan image prompts', 'Checks every Image Prompt against the channel rules: style lock, 16:9 framing, camera framing, text-risk props, closed mouths and toddler safety. Edit prompts right here.'),
      h('div.toolbar', h('button.primary', { onclick: () => call('scan:images') }, p.imageScanAt ? 'Re-scan' : 'Scan image prompts')),
      h('div.grid', p.scenes.map((s) => s.startImage ? reuseCard(s, p.imageScanAt ? lintList(s.lint?.image) : null) : h(`div.card${s.lint?.image?.some((l) => l.level === 'error') ? '.failed' : ''}`,
        sceneTitle(s, (s.characters || []).map(charName).join(', ')),
        h('textarea', { value: s.imagePrompt, onchange: (e) => call('scene:update', s.id, { imagePrompt: e.target.value }) }),
        p.imageScanAt ? lintList(s.lint?.image) : h('div.small.muted', 'Not scanned yet')))),
    ];
  },

  characters() {
    const p = P();
    if (needScenes()) return needScenes();
    const add = h('input', { placeholder: 'Character name' });
    const lib = p.hfElements || [];
    const kling = !!S.settings.bindKlingElements;
    const matchPill = (c) => {
      if (!c.hfElement) return c.sheet?.files?.length ? h('span.pill', c.sheet.source === 'generated' ? 'generated sheet' : 'folder sheet') : h('span.pill.warn', 'no element');
      const label = { script: 'named in script', exact: 'exact name', picked: 'picked', saved: 'saved', suggested: 'suggested — confirm', selected: 'selected — confirm' }[c.hfMatch] || c.hfMatch;
      return h(`span.pill.${c.approved ? 'ok' : 'warn'}`, `Higgsfield: ${c.hfElement.name} · ${label}`);
    };
    const scenesWith = (c) => p.scenes.filter((s) => (s.characters || []).includes(c.id)).map((s) => s.number).join(', ');
    const picker = (c) => {
      const cand = new Set((c.hfCandidates || []).map((x) => x.id));
      const opt = (e) => h('option', { value: e.id, selected: c.hfElement?.id === e.id }, `${e.name}${e.category ? ` (${e.category})` : ''}`);
      return h('select.wfull', { disabled: busy(`char:${c.id}`), onchange: (e) => call('char:hfelement', c.id, e.target.value || null) },
        h('option', { value: '' }, lib.length ? '— no Higgsfield element —' : 'Scan to load your Higgsfield Elements'),
        cand.size ? h('optgroup', { label: 'Best matches' }, lib.filter((e) => cand.has(e.id)).map(opt)) : null,
        lib.length ? h('optgroup', { label: 'All elements (newest first)' }, lib.filter((e) => !cand.has(e.id)).map(opt)) : null);
    };
    return [
      ...header('7 · Character sheets & Higgsfield elements', 'Scan matches every character to your Higgsfield Elements library — by the element name in the script (“— element: FireTruck-Sheet”), then by name. Loose matches (e.g. an outfit variant like Milo-Diwali-Sheet) are only suggested until you approve. No element? Generate a sheet and save it to Higgsfield Elements.'),
      h('div.toolbar',
        h('button.primary', { disabled: busy('characters:scan'), onclick: () => call('chars:scan') }, busy('characters:scan') ? 'Scanning…' : 'Scan Higgsfield Elements + folder'),
        h('button', { onclick: () => call('chars:folder') }, 'Open characters folder'),
        add, h('button', { onclick: () => add.value.trim() && call('char:add', add.value.trim()) }, 'Add character'),
        lib.length ? h('span.small.muted', `${lib.length} elements in your library`) : null),
      h('div.grid', p.characters.map((c) => {
        const running = busy(`char:${c.id}`);
        const own = c.sheet?.source === 'generated' || c.sheet?.source === 'folder';
        return h(`div.card${c.approved ? '.approved' : c.hfElement ? '.failed' : ''}`,
          h('header', h('h3', c.name), h('span.right', matchPill(c))),
          c.elementName && h('div.small.muted', `Script element: ${c.elementName}`),
          h('label.small.muted', 'Higgsfield element'), picker(c),
          running && c.hfElement ? h('div.media', 'Loading element…')
            : c.sheet?.status === 'running' ? h('div.media', generatingBox(c.sheet, 'character sheet'))
            : c.sheet?.files?.length ? h('div.thumbs', c.sheet.files.map((f) => h('img', { src: `${fileUrl(f)}?v=${c.sheet.at || 0}`, title: c.hfElement?.name || '', onclick: () => lightbox(f) }))) : h('div.media', c.sheet?.status === 'running' ? generatingBox(c.sheet, 'character sheet') : running ? 'Working…' : 'No element or sheet yet'),
          c.hfElement && h('div.small.muted', `${c.hfElement.name}${c.hfElement.description ? ` — ${c.hfElement.description}` : ''}`),
          c.hfElement && h(`div.small.${c.approved ? 'ok' : 'warn'}`, c.approved
            ? `✓ Used as the reference for ${c.name} in: ${scenesWith(c) || 'no scenes yet'}`
            : `Preview only — click “Use this element” to use it for ${c.name} in: ${scenesWith(c) || 'no scenes yet'}`),
          c.sheet?.status === 'error' && h('div.status.error', c.sheet.error),
          h('details', h('summary', 'Description / kind'),
            h('div.row', h('select', { onchange: (e) => call('char:update', c.id, { kind: e.target.value }) },
              ['Characters', 'Animals', 'Items', 'Costumes', 'Scenes', 'Others'].map((k) => h('option', { selected: c.kind === k }, k)))),
            h('textarea.short', { placeholder: 'Description (from the script\'s locked description / CHARACTER REFERENCE SHEET block)', value: c.description, onchange: (e) => call('char:update', c.id, { description: e.target.value }) })),
          !c.hfElement && h('details', { open: !c.sheet?.files?.length },
            h('summary', `Sheet prompt — ${{ md: 'from the .md', edited: 'edited', name: 'no .md description found' }[c.sheetPromptFrom]}`),
            h('textarea.tall', { value: c.sheetPromptPreview, onchange: (e) => call('char:update', c.id, { sheetPromptOverride: e.target.value.trim() === '' ? null : e.target.value }) }),
            c.sheetPromptFrom === 'edited' ? h('button.link', { onclick: () => call('char:update', c.id, { sheetPromptOverride: null }) }, 'Reset to the .md prompt') : null,
            h('div.small.muted', `Generates with Higgsfield · ${[S.settings.imageModel, S.settings.imageModel === 'gpt_image_2_5' ? S.settings.imageVariant : null, S.settings.imageAspect, S.settings.imageResolution, S.settings.imageQuality].filter(Boolean).join(' · ')}`)),
          h('div.row',
            h(c.approved ? 'button.good' : 'button.primary', { disabled: !c.sheet?.files?.length, onclick: () => call('char:approve', c.id, !c.approved) }, c.approved ? 'Approved ✓' : c.hfElement ? 'Use this element' : 'Approve'),
            h('button', { disabled: running, onclick: () => (c.sheet?.files?.length && !confirm('Generate a new sheet on Higgsfield? This uses credits and replaces the current design.')) || call('char:sheet', c.id) }, c.sheet?.source === 'generated' ? 'Regenerate sheet' : 'Generate sheet'),
            own && c.approved && !c.hfElement ? h('button', { disabled: running, onclick: () => call('char:hfsave', c.id) }, 'Save to Higgsfield Elements') : null,
            kling ? h('button', { disabled: !c.approved || running, onclick: () => call('char:element', c.id) }, c.elementId ? 'Re-create Kling element' : 'Kling element (clips)') : null));
      })),
      h('h3', 'Characters per scene'),
      h('div.box', h('table', h('tr', h('th', 'Scene'), h('th', 'Characters'), h('th', 'Higgsfield elements used'), kling ? h('th', 'Kling elements') : null),
        p.scenes.map((s) => h('tr', h('td', `${s.number} — ${s.name}`), h('td', (s.characters || []).map(charName).join(', ') || '—'),
          h('td', (s.characters || []).map((cid) => p.characters.find((c) => c.id === cid)).filter((c) => c?.hfElement).map((c) => c.hfElement.name).join(', ') || h('span.muted', '—')),
          kling ? h('td', (s.elements || []).map((e) => `${e.name}: ${e.id}`).join(', ') || h('span.muted', '—')) : null)))),
    ];
  },

  images() {
    const p = P();
    if (needScenes()) return needScenes();
    const missing = p.scenes.filter((s) => !s.startImage && s.image?.status !== 'done' && s.image?.status !== 'running' && !s.imageQueued);
    const first = p.scenes[0];
    return [
      ...header('8 · Generate scene images', `${['Higgsfield', S.settings.imageModel, S.settings.imageModel === 'gpt_image_2_5' ? S.settings.imageVariant : null, S.settings.imageAspect, S.settings.imageResolution].filter(Boolean).join(' · ')} makes each keyframe, with the scene\'s approved character sheets as image references. ${S.settings.qcMode === 'claude' ? 'With auto-QC on, every image is checked by Claude and regenerated with a corrected prompt if it fails.' : 'With auto-QC on, every image gets the free technical check (size, shape, not blank) and is regenerated if it fails.'}`),
      h('div.toolbar',
        h('button.primary', { disabled: !first || busy(`image:${first?.id}`), onclick: () => call('image:generate', first.id) }, `Generate ${sceneLabel(first?.number)} first`),
        h('button', { disabled: !missing.length, onclick: () => {
          if (!first?.imageApproved && !confirm(`${sceneLabel(first?.number)} isn't approved yet — the rule is to lock its look first. Generate all anyway?`)) return;
          if (confirm(`Generate ${missing.length} image(s) on Higgsfield? This uses credits.`)) call('images:generate', missing.map((s) => s.id));
        } }, `Generate all missing (${missing.length})`)),
      h('div.grid', p.scenes.map((s) => s.startImage ? reuseCard(s) : h(`div.card${s.imageApproved ? '.approved' : ''}`,
        sceneTitle(s, qcPill(s.image)),
        h('div.media', s.image?.status === 'done' ? img(s.image.file) : s.image?.status === 'running' ? generatingBox(s.image, 'image') : statusLine(s.image, 'image')),
        h('details', h('summary', 'Prompt & reference'),
          h('textarea', { value: s.imagePrompt, onchange: (e) => call('scene:update', s.id, { imagePrompt: e.target.value }) }),
          h('div.row.small', 'Set reference image', h('select', { onchange: (e) => call('scene:update', s.id, { refSceneId: e.target.value || null }) },
            h('option', { value: '' }, 'None (character sheet)'), p.scenes.filter((o) => o.id !== s.id && o.image?.file).map((o) => h('option', { value: o.id, selected: s.refSceneId === o.id }, `${sceneLabel(o.number)}`)))),
          h('div.small.muted', `Elements: ${(s.elements || []).map((e) => `${e.name} (${e.id})`).join(', ') || 'none'}`)),
        h('div.row', h('button', { disabled: busy(`image:${s.id}`), onclick: () => (s.image?.status !== 'done' || confirm('Regenerate? Uses credits.')) && call('image:generate', s.id) }, s.image?.status === 'done' ? 'Regenerate' : 'Generate'),
          s.image?.status === 'done' ? editToggle(`image:${s.id}`, s.imagePrompt) : null,
          s.image?.status === 'done' ? h(s.imageApproved ? 'button.good' : 'button.primary', { onclick: () => call('image:approve', s.id, !s.imageApproved) }, s.imageApproved ? 'Approved ✓' : 'Approve') : null,
          statusLine(s.image, 'image', s.imageQueued)),
        editPanel(`image:${s.id}`, { credits: 'Higgsfield', label: `Image Prompt for ${sceneLabel(s.number)} — the edit is saved to this scene and used for the new version (v${(s.imageAttempts?.length || 0) + 1}).`,
          onRun: async (text) => { await call('scene:update', s.id, { imagePrompt: text }); await call('image:generate', s.id); } })))),
    ];
  },

  imageQc() {
    const p = P();
    if (needScenes()) return needScenes();
    const done = p.scenes.filter((s) => !s.startImage && s.image?.status === 'done');
    const failing = done.filter((s) => s.image.qc && !s.image.qc.pass);
    return [
      ...header('9 · Image QC', claudeQc()
        ? 'Claude compares each image with its Image Prompt and the character reference sheets: character match, extra/missing subjects, text, anatomy, framing, props, closed mouths, style and safety.'
        : 'Technical only (free): each image is checked for a readable file, the right aspect ratio, the right size and a non-blank picture. Character match, anatomy and text are for you to check by eye in Step 10. Switch QC mode to Claude in Settings for a full visual review.'),
      claudeQc() && !S.hasApiKey && h('div.box.warn', 'QC mode is Claude: add your Anthropic API key in Settings, or switch QC mode to Technical only.'),
      h('div.toolbar',
        h('button.primary', { disabled: !done.length || (claudeQc() && !S.hasApiKey), onclick: () => call('images:qc', done.filter((s) => !s.image.qc).map((s) => s.id), false) }, 'QC unchecked images'),
        h('button', { disabled: !done.length || (claudeQc() && !S.hasApiKey) || done.some((s) => s.image.qcStatus === 'running'), onclick: () => confirm(`Re-run QC on all ${done.length} image(s)? ${claudeQc() ? 'Claude mode: each check uses the Anthropic API.' : 'Technical checks are free.'}`) && call('images:qc', done.map((s) => s.id), false) }, `Re-QC all (${done.length})`),
        h('button', { disabled: !failing.length, onclick: () => confirm(`Regenerate ${failing.length} failing image(s)${claudeQc() ? ' with corrected prompts' : ''}?`) && call('images:qc', failing.map((s) => s.id), true) }, `Auto-fix failing (${failing.length})`)),
      h('div.grid', done.map((s) => h(`div.card${s.image.qc ? (s.image.qc.pass ? '.approved' : '.failed') : ''}`,
        sceneTitle(s, qcPill(s.image)),
        h('div.media', img(s.image.file)),
        s.image.qc && h('div.small', s.image.qc.summary), issues(s.image.qc),
        s.image.qcError && h('div.status.error', s.image.qcError),
        s.image.qc?.fix_prompt && h('details', h('summary', 'Suggested corrected prompt'), h('div.small', s.image.qc.fix_prompt)),
        h('div.row', h('button', { disabled: s.image.qcStatus === 'running', onclick: () => call('image:qc', s.id, false) }, 'Run QC'),
          s.image.qc && !s.image.qc.pass && h('button.primary', { onclick: () => call('image:qc', s.id, true) }, 'Regenerate with fix'))))),
    ];
  },

  imageApproval() {
    const p = P();
    if (needScenes()) return needScenes();
    return [
      ...header('10 · Review & approve images', 'Human sign-off. Only approved images are animated. Pick an earlier version, or edit the prompt and regenerate. Scenes that reuse another scene\'s image follow that scene\'s approval.'),
      (() => {
        const pending = p.scenes.filter((s) => !s.startImage && s.image?.status === 'done' && !s.imageApproved);
        const passed = pending.filter((s) => s.image.qc?.pass);
        return h('div.toolbar',
          h('button.primary', { disabled: !passed.length, onclick: () => call('images:approve', passed.map((s) => s.id)) }, `Approve all QC-passed (${passed.length})`),
          h('button', { disabled: !pending.length, onclick: () => confirm(`Approve all ${pending.length} image(s)${pending.length > passed.length ? `, including ${pending.length - passed.length} not QC-passed` : ''}?`) && call('images:approve', pending.map((s) => s.id)) }, `Approve all (${pending.length})`),
          h('span.small.muted', `${p.scenes.filter((s) => !s.startImage && s.imageApproved).length} approved`));
      })(),
      h('div.grid', p.scenes.map((s) => s.startImage ? reuseCard(s, h('div.small', s.imageReady ? h('span.ok', `✓ ${sceneLabel(s.sourceNumber)} is approved`) : h('span.warn', `Follows ${sceneLabel(s.sourceNumber || s.startImage.from)}'s approval`))) : h(`div.card${s.imageApproved ? '.approved' : ''}`,
        sceneTitle(s, qcPill(s.image)),
        h('div.media', s.image?.status === 'done' ? img(s.image.file) : statusLine(s.image, 'image')),
        s.imageAttempts?.length > 1 && h('div.thumbs', s.imageAttempts.map((a) => h(`img${a.n === s.image?.attempt ? '.cur' : ''}`, { src: fileUrl(a.file), title: `v${a.n}`, onclick: () => call('image:attempt', s.id, a.n) }))),
        s.image?.qc && !s.image.qc.pass && issues(s.image.qc),
        h('details', h('summary', 'Edit prompt'), h('textarea', { value: s.imagePrompt, onchange: (e) => call('scene:update', s.id, { imagePrompt: e.target.value }) }),
          h('button', { onclick: () => confirm('Regenerate with this prompt? Uses credits.') && call('image:generate', s.id) }, 'Regenerate')),
        h('div.row',
          h(s.imageApproved ? 'button.good' : 'button.primary', { disabled: s.image?.status !== 'done', onclick: () => call('image:approve', s.id, !s.imageApproved) }, s.imageApproved ? 'Approved ✓ (click to undo)' : 'Approve'),
          s.image?.qc && !s.image.qc.pass && !s.imageApproved && h('span.small.warn', 'QC flagged issues — approving overrides QC'))))),
    ];
  },

  videoPrompts() {
    const p = P();
    if (needScenes()) return needScenes();
    return [
      ...header('11 · Scan video prompts', 'Checks each Video Prompt scene by scene: Subject line, SHOT beats for the multi-shot camera, camera variety between consecutive scenes, 3–15s duration (3–30 s on Kling 4.0), SHOT windows inside the clip, no lip sync, and element bindings.'),
      h('div.toolbar', h('button.primary', { onclick: () => call('scan:videos') }, p.videoScanAt ? 'Re-scan' : 'Scan video prompts')),
      h('div.grid', p.scenes.map((s) => h(`div.card${s.lint?.video?.some((l) => l.level === 'error') ? '.failed' : ''}`,
        sceneTitle(s),
        h('textarea', { value: s.videoPrompt, onchange: (e) => call('scene:update', s.id, { videoPrompt: e.target.value }) }),
        h('div.row.small', 'Clip length', h('input', { type: 'number', min: 3, max: 15, value: s.duration ?? '', class: 'w70', onchange: (e) => call('scene:update', s.id, { duration: Number(e.target.value) || null }) }), 's'),
        p.videoScanAt ? videoLint(s) : h('div.small.muted', 'Not scanned yet')))),
    ];
  },

  clips() {
    const p = P();
    if (needScenes()) return needScenes();
    const ready = p.scenes.filter((s) => s.imageReady && s.clip?.status !== 'done' && s.clip?.status !== 'running' && !s.clipQueued);
    const queuedN = p.scenes.filter((s) => s.clipQueued).length;
    const runningN = p.scenes.filter((s) => s.clip?.status === 'running').length;
    return [
      ...header('12 · Generate clips', `${clipModelLabel(S.settings.clipModel)} at ${S.settings.clipAspect} ${S.settings.clipResolution}${S.settings.multiShot && /^kling-video-v3/.test(S.settings.clipModel) ? ' with multi-shot camera' : ''}: the approved image is the first frame (scenes marked “Start image: … Scene 8A” continue from 8A), character elements are bound, SHOT beats drive the cuts.`),
      h('div.toolbar', h('button.primary', { disabled: !ready.length, onclick: () => confirm(`Generate ${ready.length} clip(s) with ${clipModelLabel(S.settings.clipModel)}? This uses ${/seedance/.test(S.settings.clipModel) ? 'Higgsfield' : 'Kling'} credits.`) && call('clips:generate', ready.map((s) => s.id)) }, `Generate all approved (${ready.length})`),
        (queuedN || runningN) ? h('span.small.muted', `${runningN} generating · ${queuedN} queued — Settings → Parallel jobs sets how many run at once; Kling “too many requests” answers are retried automatically.`) : null),
      h('div.grid', p.scenes.map((s) => h(`div.card${s.clipApproved ? '.approved' : ''}`,
        sceneTitle(s, qcPill(s.clip)),
        h('div.media', s.clip?.status === 'done' ? vid(s.clip.file) : s.clip?.status === 'running' ? generatingBox(s.clip, 'clip') : (s.image?.file || s.sourceImage) ? img(s.image?.file || s.sourceImage) : 'No image'),
        s.startImage && h('div.small.run', s.clip?.startFrom ? `First frame: ${s.clip.startFrom}` : reuseNote(s)),
        s.startStale && h('div.small.warn', `${sceneLabel(s.sourceNumber)}'s clip changed after this clip was made — regenerate so the motion continues smoothly.`),
        h('div.row', h('button', { disabled: !s.imageReady || busy(`clip:${s.id}`), onclick: () => (s.clip?.status !== 'done' || confirm('Regenerate? Uses credits.')) && call('clip:generate', s.id) }, s.clip?.status === 'done' ? 'Regenerate' : 'Generate clip'),
          s.clip?.status === 'done' ? editToggle(`clip:${s.id}`, s.videoPrompt) : null,
          !s.imageReady ? h('span.small.warn', s.startImage ? `${sceneLabel(s.sourceNumber || s.startImage.from)}'s image not approved` : 'Image not approved') : statusLine(s.clip, 'clip', s.clipQueued)),
        editPanel(`clip:${s.id}`, { credits: 'Kling', label: `Video Prompt for ${sceneLabel(s.number)} — the edit is saved to this scene and used for the new clip (v${(s.clipAttempts?.length || 0) + 1}). The shared negative prompt is added automatically.`,
          onRun: async (text) => { await call('scene:update', s.id, { videoPrompt: text }); await call('clip:generate', s.id); } })))),
    ];
  },

  clipQc() {
    const p = P();
    if (needScenes()) return needScenes();
    const done = p.scenes.filter((s) => s.clip?.status === 'done');
    const failing = done.filter((s) => s.clip.qc && !s.clip.qc.pass);
    return [
      ...header('13 · Clip QC — frame by frame', claudeQc()
        ? 'Each clip is uploaded to the Higgsfield sandbox. Every frame is scanned for black, frozen and cut frames, and 48 timestamped frames are reviewed by Claude for character drift, morphing, extra limbs, lip movement, text and missing SHOT beats. Overlay captions are added later, so their spelling is checked in Step 15.'
        : 'Technical only (free): the Higgsfield sandbox checks every frame for duration, resolution, black and frozen frames, and makes frame sheets (48 timestamped frames). Open “Frame sheets” on each card to spot character drift, extra limbs or text yourself. Overlay captions are added later, so their spelling is checked in Step 15.'),
      claudeQc() && !S.hasApiKey && h('div.box.warn', 'QC mode is Claude: add your Anthropic API key in Settings, or switch QC mode to Technical only.'),
      h('div.toolbar',
        h('button.primary', { disabled: !done.length || (claudeQc() && !S.hasApiKey), onclick: () => call('clips:qc', done.filter((s) => !s.clip.qc).map((s) => s.id), false) }, 'QC unchecked clips'),
        h('button', { disabled: !done.length || (claudeQc() && !S.hasApiKey) || done.some((s) => s.clip.qcStatus === 'running'), onclick: () => confirm(`Re-run QC on all ${done.length} clip(s)? ${claudeQc() ? 'Claude mode: each check uses the Anthropic API.' : 'Technical checks are free.'}`) && call('clips:qc', done.map((s) => s.id), false) }, `Re-QC all (${done.length})`),
        h('button', { disabled: !failing.length, onclick: () => confirm(`Regenerate ${failing.length} failing clip(s) on Kling? This uses Kling credits. Clips with a corrected prompt from Claude use it; the others use their current Video Prompt (edit it in Step 11 first if needed).`) && call('clips:qc', failing.map((s) => s.id), true) }, `Auto-fix failing (${failing.length})`)),
      h('div.grid', done.map((s) => h(`div.card${s.clip.qc ? (s.clip.qc.pass ? '.approved' : '.failed') : ''}`,
        sceneTitle(s, qcPill(s.clip)),
        h('div.media', vid(s.clip.file)),
        s.clip.qc && h('div.small', s.clip.qc.summary),
        s.clip.qc?.tech && h('div.small.muted', `${s.clip.qc.tech.width}×${s.clip.qc.tech.height} · ${s.clip.qc.tech.fps}fps · ${s.clip.qc.tech.frames} frames · ${s.clip.qc.tech.duration}s · cuts at ${s.clip.qc.tech.cuts.join(', ') || 'none'}`),
        issues(s.clip.qc), s.clip.qc?.tech?.notes?.length ? h('ul.lint', s.clip.qc.tech.notes.map((n) => h('li.warn', `Warning (not a failure): ${n}`))) : null,
        s.clip.qcError && h('div.status.error', s.clip.qcError),
        s.clip.qc?.sheets?.length && h('details', h('summary', `Frame sheets (${s.clip.qc.sheets.length})`), h('div.sheets', s.clip.qc.sheets.map((f) => img(f)))),
        h('div.row', h('button', { disabled: s.clip.qcStatus === 'running', onclick: () => call('clip:qc', s.id, false) }, 'Run QC'),
          s.clip.qc && !s.clip.qc.pass && h('button.primary', { onclick: () => confirm(`Regenerate ${sceneLabel(s.number)}'s clip on Kling? This uses Kling credits.`) && call('clip:qc', s.id, true) }, 'Regenerate with fix')),
        s.clip.qc && !s.clip.qc.pass && h('details', h('summary', s.clip.qc.fix_prompt ? 'Corrected Video Prompt (from Claude) — used by Regenerate with fix' : 'Regenerate with fix uses the current Video Prompt'),
          s.clip.qc.fix_prompt ? h('div.small', s.clip.qc.fix_prompt)
            : [h('div.small.muted', 'Technical-only QC has no corrected prompt. Edit the prompt below (or in Step 11) if the problem comes from it; otherwise a fresh roll often fixes glitches.'),
              h('textarea', { value: s.videoPrompt, onchange: (e) => call('scene:update', s.id, { videoPrompt: e.target.value }) })])))),
    ];
  },

  clipApproval() {
    const p = P();
    if (needScenes()) return needScenes();
    return [
      ...header('14 · Approve clips', 'Watch every clip. Only approved clips go into the final video.'),
      h('div.grid', p.scenes.map((s) => h(`div.card${s.clipApproved ? '.approved' : ''}`,
        sceneTitle(s, qcPill(s.clip)),
        h('div.media', s.clip?.status === 'done' ? vid(s.clip.file) : statusLine(s.clip, 'clip')),
        s.clipAttempts?.length > 1 && h('div.row.small', 'Version', s.clipAttempts.map((a) => h(a.n === s.clip?.attempt ? 'button.good' : 'button', { onclick: () => call('clip:attempt', s.id, a.n) }, `v${a.n}`))),
        s.clip?.qc && !s.clip.qc.pass && issues(s.clip.qc),
        h('div.row', h(s.clipApproved ? 'button.good' : 'button.primary', { disabled: s.clip?.status !== 'done', onclick: () => call('clip:approve', s.id, !s.clipApproved) }, s.clipApproved ? 'Approved ✓ (click to undo)' : 'Approve clip'),
          s.clip?.qc && !s.clip.qc.pass && !s.clipApproved && h('span.small.warn', 'QC flagged issues — approving overrides QC'))))),
    ];
  },

  preview() {
    const p = P();
    if (needProject()) return needProject();
    const f = p.final;
    if (f?.status !== 'done' || !f.file) return [...header('16 · Preview & download MP4'), h('div.empty', 'Render the final video in step 15 first.')];
    const mb = (b) => `${(b / 1048576).toFixed(1)} MB`;
    const failed = (f.checks || []).filter((c) => !c.pass);
    const player = h('video.final-player', { src: fileUrl(f.file), controls: true, preload: 'metadata' });
    return [
      ...header('16 · Preview final video & download MP4', 'Watch the finished episode end to end, then save the MP4 wherever you want it.'),
      h('div.preview',
        h('div.player-wrap', player,
          h('div.row.mt',
            h('button.primary', { onclick: async () => { const d = await call('final:download'); if (d) refresh(); } }, '⬇ Download MP4…'),
            h('button', { onclick: () => call('open:show', f.file) }, 'Show in episode folder'),
            h('button', { onclick: () => { player.currentTime = 0; player.play(); } }, '↺ Play from start'),
            h('span.small.muted', 'Jump to scene:'),
            ...p.scenes.map((s) => { const r = /^(\d+):(\d+(?:\.\d+)?)/.exec(s.timecode || ''); const t = r ? +r[1] * 60 + +r[2] : null;
              return t == null ? null : h('button.link', { title: s.name, onclick: () => { player.currentTime = t; player.play(); } }, s.number); }))),
        h('div.box.preview-info',
          h('h3', f.allPassed ? h('span.ok', '✓ Passed all QC checks') : h('span.err', `✗ ${failed.length || 'Some'} QC check(s) failed`)),
          kv('File', f.file.split(/[\\/]/).pop(),
            'Length', f.duration ? `${f.duration}s` : '—',
            'Resolution', `${S.settings.finalWidth || 1920}×${S.settings.finalHeight || 1080}`,
            'Loudness', f.lufs != null ? `${f.lufs} LUFS · peak ${f.truePeak} dBTP` : '—',
            'Rendered', new Date(f.at).toLocaleString()),
          failed.length ? h('ul.issues', failed.map((c) => h('li.major', `${c.name} — ${c.detail}`))) : null,
          f.visual && h('div.small', h(`span.pill.${f.visual.pass ? 'ok' : 'err'}`, `AI review ${f.visual.pass ? 'pass' : 'fail'} · ${f.visual.score}`), ' ', f.visual.summary),
          !f.allPassed && h('div.small.warn', 'You can still download it, or fix the issues and re-render in step 15.'),
          f.downloads?.length ? [h('h4.muted', 'Downloaded to'), ...f.downloads.slice().reverse().map((d) => h('div.small', h('button.link', { onclick: () => call('open:show', d.path) }, d.path), h('span.muted', ` · ${mb(d.bytes)} · ${new Date(d.at).toLocaleString()}`)))] : null)),
    ];
  },

  final() {
    const p = P();
    if (needScenes()) return needScenes();
    const f = p.final;
    const unapproved = p.scenes.filter((s) => !s.clipApproved);
    // Scene start times come from the script; if Step 4's measured song timings weren't applied, picture and song drift apart.
    const timingPending = !p.timing?.verifiedAt ? 'Song timings were never verified (Step 4) — scenes are cut to the script\'s times, which may not match the song.'
      : p.timing.proposals?.some((x) => x.changed && !x.applied && !x.dismissed) ? 'Some Step 4 timing suggestions are not applied — those scenes will start at the script\'s times, not where their lyrics are sung.' : null;
    const ov = p.overlays.map(({ check, ...o }) => ({ ...o }));
    // Spelling: Electron's spell checker on each caption's words (cast names and accepted words are skipped).
    const problems = p.overlays.map((o) => o.check ? { misspelled: window.spell ? window.spell.misspelled(o.check.words) : [], typos: o.check.typos } : null);
    const flagged = problems.filter((x) => x && (x.misspelled.length || x.typos.length)).length;
    const spellRow = (i) => {
      const x = problems[i];
      if (!x || (!x.misspelled.length && !x.typos.length)) return null;
      return h('tr', h('td'), h('td', { colspan: 6 }, h('div.small.warn',
        x.misspelled.length ? ['Check spelling: ', ...x.misspelled.map((w) => [h('b', `“${w}”`), ' ', h('button.link', { onclick: () => call('spell:ok', w) }, 'it’s correct'), '  '])] : null,
        x.typos.length ? ` ${x.typos.join(' · ')}` : null)));
    };
    const save = () => call('overlays:set', ov);
    const field = (o, k, attrs = {}) => h('input', { value: o[k] ?? '', ...attrs, onchange: (e) => { o[k] = attrs.type === 'number' ? Number(e.target.value) : e.target.value; save(); } });
    const posSel = (o) => h('select', { onchange: (e) => { o.position = e.target.value; save(); } },
      (o.type === 'image' ? ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'top', 'bottom', 'center', 'lower-third'] : ['top', 'top-left', 'top-right', 'center', 'bottom', 'lower-third'])
        .map((x) => h('option', { selected: o.position === x }, x)));
    const tabs = h('div.tabs',
      h(asm.mode === 'render' ? 'button.primary' : 'button', { onclick: () => { asm.mode = 'render'; render(); } }, 'Option 1 · Render in the app'),
      h(asm.mode === 'meta' ? 'button.primary' : 'button', { onclick: async () => { asm.mode = 'meta'; asm.data = await call('final:metadata'); render(); } }, 'Option 2 · Metadata for Claude chat'));
    if (asm.mode === 'meta') return [
      ...header('15 · Assemble final video — metadata for Claude', 'The approved clips in song order with their generation IDs (Kling or Higgsfield), scene start/end on the song, the song and the overlays. Copy it into a Claude chat that has the Kling and Higgsfield connectors, and ask it to assemble the video.'),
      tabs, metaView(asm.data),
    ];
    return [
      ...header('15 · Assemble final video — song + clips + overlays → MP4', `Rendered in the Higgsfield sandbox: clips are cut to the verified scene timings, scaled to ${S.settings.finalWidth}×${S.settings.finalHeight}, overlays are burned in, the song is mastered to ${S.settings.lufs} LUFS / ${S.settings.truePeak} dBTP, then the final file is QC'd (duration, resolution, loudness, true peak, black frames, plus an AI review of the whole episode).`),
      tabs,
      p.cutaways?.length ? [h('h3', 'Edit-only segments from the script'),
        h('div.box', h('div.small.muted', 'These parts of the song get no new clip: they are cut from another scene\'s approved clip (a still = one frame held), exactly as the script\'s timing table says.'),
          h('table', h('tr', h('th', 'Segment'), h('th', 'Start'), h('th', 'End'), h('th', 'From')),
            p.cutaways.map((c) => { const src = p.scenes.find((x) => String(x.number).toLowerCase() === String(c.source).toLowerCase());
              return h('tr', h('td', c.label), h('td', fmt(c.start)), h('td', fmt(c.end)), h('td', `${sceneLabel(c.source)}${c.still ? ' (still)' : ''} `, src?.clipApproved ? h('span.ok', '✓') : h('span.warn', src?.clip ? 'clip not approved' : 'no clip yet'))); })))] : null,
      h('h3', 'Overlays'),
      h('div.box', h('table', h('tr', h('th', 'Type'), h('th', 'Text / file'), h('th', 'Start (s)'), h('th', 'End (s)'), h('th', 'Position'), h('th', 'Size'), h('th', '')),
        !ov.length ? h('tr', h('td', { colspan: 7 }, h('span.small.warn', 'No overlays yet — the script has no on-screen text the app could find. Add captions below or click “Reload overlays from script”.'))) : null,
        ov.map((o, i) => [h('tr', h('td', o.type === 'image' ? 'image' : o.scene ? `text · ${sceneLabel(o.scene)}` : 'text'),
          h('td', o.type === 'image' ? h('span.small', o.file.split(/[\\/]/).pop()) : field(o, 'text', { class: 'wfull', spellcheck: 'true' })),
          h('td', field(o, 'start', { type: 'number', step: 0.1, class: 'w80' })), h('td', field(o, 'end', { type: 'number', step: 0.1, class: 'w80' })),
          h('td', posSel(o)), h('td', field(o, 'size', { type: 'number', step: 0.01, class: 'w70', placeholder: o.type === 'image' ? '0.12' : '0.075' })),
          h('td', h('button.link', { onclick: () => { ov.splice(i, 1); save(); } }, 'Remove'))), spellRow(i)])),
        h('div.row', { class: 'mt' },
          h('button', { onclick: () => { ov.push({ type: 'text', text: 'New caption', start: 0, end: 3, position: 'bottom' }); save(); } }, '+ Text overlay'),
          h('button', { onclick: () => call('overlay:image') }, '+ Logo / image overlay'),
          h('button', { onclick: () => (!p.overlays.some((o) => o.source === 'script') || confirm('Reload the overlays written in the script? Script captions you edited here are replaced; logos and captions you added here are kept.')) && call('overlays:reload') }, 'Reload overlays from script'),
          h('span.small.muted', 'From the script: an “On-screen text / Overlays” table and quoted text in each scene’s “Editing:” notes (e.g. Editing: day chip "MONDAY" top (0.5–3 s)).'))),
      timingPending ? h('div.box.warn', `⚠ ${timingPending} `, h('button.link', { onclick: () => { current = 'timing'; render(); } }, 'Open Step 4')) : null,
      flagged ? h('div.box.warn', `⚠ ${flagged} overlay caption(s) may have spelling mistakes — fix them above, or click “it’s correct” for names and song words. Overlays are burned into the video exactly as typed.`)
        : p.overlays.some((o) => o.type !== 'image') ? h('div.small.ok', '✓ Overlay spelling checked') : null,
      h('div.toolbar',
        h('button.primary', { disabled: busy('final') || !p.song?.url, onclick: () => (!timingPending || confirm(`${timingPending}\n\nRender anyway?`)) && (!flagged || confirm(`${flagged} overlay caption(s) may have spelling mistakes. Render anyway?`)) && call('final:assemble', false) }, f?.status === 'done' ? 'Re-render final video' : 'Render final video'),
        unapproved.length ? h('span.warn', `Not approved: scenes ${unapproved.map((s) => s.number).join(', ')}`) : null,
        unapproved.length ? h('button.bad', { onclick: () => confirm('Render with unapproved clips? Scenes without a clip are skipped.') && call('final:assemble', true) }, 'Render anyway') : null,
        f?.status === 'running' && h('span.status.running', '⏱ ', timer(f.at), ` · Working: ${f.step}…`),
        f?.status === 'error' && h('span.status.error', f.error)),
      f?.status === 'done' && h('div.box',
        h('h3', f.allPassed ? h('span.ok', '✓ Final video passed all QC checks') : h('span.err', '✗ Some QC checks failed')),
        h('table', f.checks.map((c) => h('tr', h('td', c.pass ? h('span.ok', '✓') : h('span.err', '✗')), h('td', c.name), h('td.muted', c.detail)))),
        f.visual && [h('div', { class: 'mt' }, h(`span.pill.${f.visual.pass ? 'ok' : 'err'}`, `AI review ${f.visual.pass ? 'pass' : 'fail'} · ${f.visual.score}`), ' ', f.visual.summary), issues(f.visual)],
        f.timeline?.length ? h('details', { class: 'mt' }, h('summary', 'Scene timeline in the final video'),
          h('table', h('tr', h('th', 'Scene'), h('th', 'Starts'), h('th', 'Ends'), h('th', 'Still lead-in skipped'), h('th', 'Last frame held')),
            f.timeline.map((t) => h('tr', h('td', t.scene), h('td', fmt(t.start)), h('td', fmt(t.end)), h('td', t.trimmed_lead ? `${t.trimmed_lead}s` : '—'), h('td', t.held_end > 0.05 ? `${t.held_end}s` : '—'))))) : null,
        h('div.media', { class: 'mt' }, vid(f.file)),
        h('div.row', { class: 'mt' }, h('button.primary', { onclick: () => { current = 'preview'; render(); } }, 'Next: Preview & download →'), h('button', { onclick: () => call('open:show', f.file) }, 'Show in folder'), h('span.small.muted', f.file))),
    ];
  },
};

// ---------------------------------------------------------------- chrome wiring
$$('.conn-btn').forEach((btn) => btn.addEventListener('click', async () => {
  const el = btn.closest('.conn');
  el.classList.add('connecting');
  btn.textContent = 'Waiting for browser…';
  btn.disabled = true;
  try { S.status = await call('mcp:connect', el.dataset.key); } catch {}
  el.classList.remove('connecting');
  renderChrome();
}));

$('#btn-credits').addEventListener('click', async () => {
  const c = await call('mcp:credits');
  const lines = [];
  if (c.higgsfield) lines.push(`Higgsfield: ${c.higgsfield.credits ?? c.higgsfield.error} credits`);
  if (c.kling) lines.push(`Kling: ${c.kling.availableRemainCredits ?? c.kling.error} credits`);
  alert(lines.join('\n') || 'Connect a service first.');
});

const form = $('.settings-form');
$('#btn-settings').addEventListener('click', async () => {
  // In Shorts Studio this button opens the Shorts settings (renderer/shorts.js), not the episode settings.
  if (typeof SH !== 'undefined' && SH.on) { if (!SH.state) await shortsRefresh(); return openShortsSettings(); }
  await refresh();
  const s = S.settings;
  const f = form.elements;
  for (const k of ['qcMode', 'continuationStart', 'imageModel', 'imageVariant', 'imageAspect', 'imageResolution', 'imageQuality', 'qcModel', 'qcEffort', 'qcMaxRetries', 'clipModel', 'clipAspect', 'clipResolution', 'batchConcurrency', 'whisperModel', 'lufs', 'truePeak']) f[k].value = s[k];
  for (const k of ['autoQc', 'trimClipLeadIn', 'autoClipQc', 'autoRegenClips', 'multiShot', 'clipAudio', 'bindKlingElements']) f[k].checked = !!s[k];
  syncClipModelOptions(true);
  f.finalRes.value = `${s.finalWidth}x${s.finalHeight}`;
  f.apiKey.value = '';
  f.apiKey.placeholder = S.hasApiKey ? '•••••••• saved (type to replace)' : 'sk-ant-…';
  f['url-higgsfield'].value = S.status.higgsfield?.url || '';
  f['url-kling'].value = S.status.kling?.url || '';
  syncImageFields();
  $('#settings').showModal();
});
// Only gpt_image_2_5 has variants; seedream_v4_5 has no resolution choice.
function syncImageFields() {
  const f = form.elements;
  f.imageVariant.disabled = f.imageModel.value !== 'gpt_image_2_5';
  f.imageResolution.disabled = f.imageModel.value === 'seedream_v4_5';
  f.imageQuality.disabled = f.imageModel.value === 'seedream_v5_pro';
}
form.elements.imageModel.addEventListener('change', syncImageFields);
$('#image-defaults').addEventListener('click', () => {
  const f = form.elements;
  Object.assign(f.imageModel, { value: 'gpt_image_2_5' }); f.imageVariant.value = 'sunburst'; f.imageAspect.value = '16:9';
  f.imageResolution.value = '2k'; f.imageQuality.value = 'high';
  syncImageFields();
});

$('#settings').addEventListener('close', async () => {
  if ($('#settings').returnValue !== 'save') return;
  const f = form.elements;
  const [fw, fh] = f.finalRes.value.split('x').map(Number);
  await call('settings:save', {
    qcMode: f.qcMode.value, qcModel: f.qcModel.value.trim(), qcEffort: f.qcEffort.value, qcMaxRetries: Number(f.qcMaxRetries.value) || 0, autoQc: f.autoQc.checked, autoRegenClips: f.autoRegenClips.checked, autoClipQc: f.autoClipQc.checked, trimClipLeadIn: f.trimClipLeadIn.checked,
    imageModel: f.imageModel.value, imageVariant: f.imageVariant.value, imageAspect: f.imageAspect.value,
    imageResolution: f.imageResolution.value, imageQuality: f.imageQuality.value,
    clipModel: f.clipModel.value,
    clipResolution: f.clipResolution.value, clipAspect: f.clipAspect.value, continuationStart: f.continuationStart.value, multiShot: f.multiShot.disabled ? f.multiShot.dataset.saved === '1' : f.multiShot.checked, clipAudio: f.clipAudio.disabled ? f.clipAudio.dataset.saved === '1' : f.clipAudio.checked, bindKlingElements: f.bindKlingElements.checked,
    batchConcurrency: Number(f.batchConcurrency.value) || 2, whisperModel: f.whisperModel.value,
    finalWidth: fw, finalHeight: fh, lufs: Number(f.lufs.value), truePeak: Number(f.truePeak.value),
  });
  if (f.apiKey.value.trim()) await call('apikey:save', f.apiKey.value.trim());
  const urls = { higgsfield: f['url-higgsfield'].value.trim(), kling: f['url-kling'].value.trim() };
  if (urls.higgsfield !== S.status.higgsfield?.url || urls.kling !== S.status.kling?.url) await call('servers:save', urls);
  refresh();
});
$$('[data-signout]').forEach((b) => b.addEventListener('click', async () => {
  if (!confirm(`Sign out of ${b.dataset.signout}?`)) return;
  S.status = await call('mcp:signout', b.dataset.signout);
  renderChrome();
}));

$('#btn-log').addEventListener('click', () => {
  const log = $('#log');
  log.classList.toggle('hidden');
  $('#btn-log').textContent = log.classList.contains('hidden') ? 'Activity log ▴' : 'Activity log ▾';
  log.scrollTop = log.scrollHeight;
});

studio.on('project:changed', (p) => { S.project = p; render(); });
studio.on('status', (s) => { S.status = s; renderChrome(); });
studio.on('toast', toast);
studio.on('log', (line) => {
  const log = $('#log');
  log.textContent += line + '\n';
  if (log.textContent.length > 300_000) log.textContent = log.textContent.slice(-200_000);
  log.scrollTop = log.scrollHeight;
  $('#log-last').textContent = line;
});

refresh().then(() => {
  // Jump to the first step that still needs work.
  const st = S.project?.steps;
  if (st) current = S.steps.find((x) => st[x.key] !== 'done')?.key || 'final';
  render();
});
