// Shorts Studio screen: separate from the Script → Video steps. Uses the shared helpers from app.js
// (h, call, toast, fileUrl, vid, img, timer, mmss) but its own state and its own shorts:* channels.
/* global h, call, toast, fileUrl, vid, img, timer, mmss, $, render, studio */

const SH = { on: false, state: null, myVideos: null, ytLink: '', metaToken: '' };

async function shortsRefresh() {
  try { SH.state = await call('shorts:state'); SH.error = null; } catch (e) { SH.error = e.message; }
  render();
}
studio.on('shorts:changed', (v) => { if (SH.state) { SH.state = { ...SH.state, ...v }; if (SH.on) render(); } });

const shBusy = (k) => !!SH.state?.busy?.[k];
const shT = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
const shStatus = (job, label) => {
  if (!job) return null;
  if (job.status === 'running' || job.status === 'uploading' || job.status === 'importing') return h('span.status.running', '⏱ ', timer(job.at), ` · ${label}${job.step || job.detail ? ` — ${job.step || job.detail}` : ''}…`);
  if (job.status === 'error') return h('span.status.error', job.error || 'failed');
  return h('span.status.done', `✓ done${job.took != null ? ` · took ${mmss(job.took)}` : ''}`);
};

function shortsNav() {
  const s = SH.state;
  const name = h('input', { placeholder: 'New Short name' });
  return [
    h('div.sh-nav-title', 'Shorts Studio'),
    h('div.small.muted', '9:16 Shorts from your finished videos — separate from Script → Video.'),
    h('div.row', name, h('button.primary', { onclick: async () => { await call('shorts:create', name.value.trim() || `Short ${new Date().toLocaleDateString()}`); shortsRefresh(); } }, '+ From video'),
      h('button', { title: 'Generate the Short from a .md script (characters, images and 9:16 clips), like Script → Video', onclick: async () => { await call('shorts:create:script', name.value.trim() || `Short ${new Date().toLocaleDateString()}`); shortsRefresh(); } }, '+ From .md')),
    ...(s?.list || []).map((x) => h(`button.step${s.short?.dir === x.dir ? '.active' : ''}`, { onclick: async () => { await call('shorts:open', x.dir); shortsRefresh(); } },
      h('span', x.name), x.kind === 'script' ? h('span.small.muted', ' · .md') : null, x.status ? h('span.small.ok', ` · ${x.status}`) : null)),
    h('div.small.muted', { class: 'mt' }, `Folder: ${s?.root || ''}`),
  ];
}

function shortsView() {
  const s = SH.state;
  if (!s) {
    if (!SH.error) shortsRefresh();
    return [h('div.panel-head', h('h2', 'Shorts Studio — 9:16 Shorts'), h('button', { onclick: openShortsSettings }, 'Shorts settings')),
      SH.error ? h('div.box.warn', `Shorts Studio could not load: ${SH.error}. Restart the app after “git pull” (npm start).`) : h('div.muted', 'Loading…')];
  }
  const sh = s.short;
  const head = [h('div.panel-head', h('h2', 'Shorts Studio — 9:16 Shorts'), h('button', { onclick: openShortsSettings }, 'Shorts settings')),
    h('p.muted', 'Pick a finished long video, let the app find its best moments, reframe to 1080×1920 with captions, preview, then publish to YouTube, Instagram and Facebook — one button each.')];
  if (!sh) return [...head, h('div.box', 'Create a new Short on the left (or open one).')];
  if (sh.kind === 'script') return scriptShortView(s, sh);
  const src = sh.source; const an = sh.analysis; const r = sh.render; const m = sh.meta;
  const acc = s.accounts;
  return [
    ...head,
    // 1. Source
    h('h3', '1 · Source video'),
    h('div.box',
      h('div.toolbar',
        h('button.primary', { disabled: shBusy('source'), onclick: () => call('shorts:source:file') }, 'Choose MP4 file'),
        h('button', { disabled: !acc.youtube.connected, title: acc.youtube.connected ? '' : 'Connect YouTube in Shorts settings', onclick: async () => { SH.myVideos = await call('shorts:myvideos'); render(); } }, 'My YouTube videos'),
        (() => { const i = h('input.wfull', { placeholder: 'or paste a YouTube link', value: SH.ytLink, oninput: (e) => { SH.ytLink = e.target.value; } });
          return [i, h('button', { disabled: shBusy('source'), onclick: () => SH.ytLink && call('shorts:source:youtube', SH.ytLink) }, 'Import link')]; })()),
      SH.myVideos ? h('div.sh-videos', SH.myVideos.filter((v) => v.seconds > 70).map((v) => h('div.sh-video',
        v.thumb ? h('img', { src: v.thumb }) : null, h('div.small', v.title), h('div.small.muted', `${mmss(v.seconds)} · ${v.views.toLocaleString()} views`),
        h('button', { onclick: () => { SH.myVideos = null; call('shorts:source:youtube', v.url, { title: v.title, description: v.description, youtubeId: v.id }); } }, 'Use this')))) : null,
      !acc.vidiq && SH.myVideos ? h('div.small.warn', 'YouTube videos are imported through vidIQ (free import) — connect vidIQ in Shorts settings, or choose the MP4 file instead.') : null,
      src ? h('div.small', { class: 'mt' }, h('b', src.title), ` · ${src.type === 'file' ? src.file : src.youtubeUrl} `, shStatus(src.status === 'ready' ? null : src, src.type === 'file' ? 'uploading to Higgsfield' : 'importing from YouTube'), src.status === 'ready' ? h('span.ok', '✓ ready') : null) : null),
    // 2. Moments
    h('h3', '2 · Best moments'),
    h('div.box',
      h('div.toolbar',
        h('label.small', 'Length ', h('select', { onchange: (e) => call('shorts:settings:save', { length: +e.target.value }).then(shortsRefresh) },
          [15, 20, 30, 45, 60].map((n) => h('option', { value: n, selected: s.settings.length === n }, `${n} s`)))),
        h('button.primary', { disabled: src?.status !== 'ready' || shBusy('analysis'), onclick: () => call('shorts:analyze') }, an?.status === 'done' ? 'Find again' : 'Find best moments'),
        shStatus(an, 'analysing in the Higgsfield sandbox')),
      h('div.small.muted', 'Scores each window on loud/energetic audio, a strong first 3 seconds, lines the song repeats (the chorus) and lively cuts; skips the intro logo and the end screen.'),
      an?.status === 'done' ? h('div.sh-moments', an.candidates.map((c, i) => h(`div.sh-moment${sh.pick?.index === i ? '.picked' : ''}`,
        c.thumbFile ? img(c.thumbFile) : null,
        h('div', h('b', `#${i + 1} · ${shT(c.start)}–${shT(c.end)}`), ` (${Math.round(c.end - c.start)} s)`),
        h('div.small.muted', `energy ${c.reasons.energy} · hook ${c.reasons.hook} · chorus ${c.reasons.chorus} · cuts ${c.reasons.cuts}`),
        c.text ? h('div.small', `“${c.text.slice(0, 120)}${c.text.length > 120 ? '…' : ''}”`) : null,
        h('button', { onclick: () => call('shorts:pick', { index: i }).then(shortsRefresh) }, sh.pick?.index === i ? 'Picked ✓' : 'Use this')))) : null,
      an?.status === 'done' ? (() => {
        const a = h('input.w80', { type: 'number', step: 0.1, value: sh.pick?.start ?? '' }); const b = h('input.w80', { type: 'number', step: 0.1, value: sh.pick?.end ?? '' });
        return h('div.row.small', { class: 'mt' }, 'Or set your own: start ', a, ' end ', b, ' s ', h('button', { onclick: () => call('shorts:pick', { start: +a.value, end: +b.value }).then(shortsRefresh) }, 'Use these times'),
          src?.type === 'file' && sh.pick ? h('button.link', { onclick: () => playSourceMoment(src.file, sh.pick.start, sh.pick.end) }, '▶ Play this moment') : null);
      })() : null,
      h('div', { id: 'sh-src-preview' })),
    // 3. Style + render
    h('h3', '3 · Reframe to 9:16, captions & render'),
    h('div.box', !sh.pick ? h('div.small.muted', 'Pick a moment first.') : [
      h('div.row',
        ...[['smart', 'Smart crop (follows the action)'], ['crop', 'Center crop'], ['blur', 'Whole frame on a blurred background']].map(([k, t]) =>
          h('label.check', h('input', { type: 'radio', name: 'shmode', checked: sh.style.mode === k, onchange: () => call('shorts:style', { mode: k }).then(shortsRefresh) }), ` ${t}`))),
      h('label.check', h('input', { type: 'checkbox', checked: !!sh.style.hook, onchange: (e) => call('shorts:style', { hook: e.target.checked }).then(shortsRefresh) }), ' Hook title on screen for the first 2.5 s: '),
      h('input.wfull', { value: sh.style.hookText || '', spellcheck: 'true', onchange: (e) => call('shorts:style', { hookText: e.target.value }).then(shortsRefresh) }),
      h('label.check', h('input', { type: 'checkbox', checked: !!sh.style.captions, onchange: (e) => call('shorts:style', { captions: e.target.checked }).then(shortsRefresh) }), ' Big song captions (from the song’s words) — one line per row, “start–end | text” in seconds:'),
      sh.style.captions ? h('textarea.tall', { spellcheck: 'true', value: (sh.style.captionLines || []).map((c) => `${c.start}–${c.end} | ${c.text}`).join('\n'),
        onchange: (e) => call('shorts:style', { captionLines: e.target.value.split('\n').map((l) => l.match(/^\s*([\d.]+)\s*[–-]\s*([\d.]+)\s*\|\s*(.+)$/)).filter(Boolean).map((x) => ({ start: +x[1], end: +x[2], text: x[3].trim() })) }).then(shortsRefresh) }) : null,
      h('div.toolbar', h('button.primary', { disabled: shBusy('render'), onclick: () => call('shorts:render') }, r?.status === 'done' ? 'Re-render' : 'Render the Short'), shStatus(r, 'rendering 1080×1920 in the Higgsfield sandbox')),
    ]),
    ...shortsTail(sh, s, r, m, 4),
  ];
}

// ---------------- A Short generated from a .md script ----------------
const ep = (m, ...a) => call('shorts:ep', m, ...a).then(shortsRefresh);
function scriptShortView(s, sh) {
  const e = s.episode; const r = sh.render; const m = sh.meta; const st = s.settings;
  const scenes = e?.scenes || []; const chars = e?.characters || [];
  const own = scenes.filter((x) => !x.startImage);
  const imagesMissing = own.filter((x) => x.image?.status !== 'done' && x.image?.status !== 'running' && !x.imageQueued);
  const imagesToApprove = own.filter((x) => x.image?.status === 'done' && !x.imageApproved);
  const clipsReady = scenes.filter((x) => x.imageReady && x.clip?.status !== 'done' && x.clip?.status !== 'running' && !x.clipQueued);
  const clipsToApprove = scenes.filter((x) => x.clip?.status === 'done' && !x.clipApproved);
  const allClips = scenes.length > 0 && scenes.every((x) => x.clipApproved);
  const charsOk = chars.length > 0 && chars.every((c) => c.approved && c.sheet?.files?.length);
  const lib = e?.hfElements || [];
  return [
    h('div.panel-head', h('h2', `Shorts Studio — ${sh.name} (from .md)`), h('button', { onclick: openShortsSettings }, 'Shorts settings')),
    h('p.muted', `Same engine as Script → Video, preset for 9:16: the script's Image Prompts make 1080×1920 images (Higgsfield), the Video Prompts make clips with ${st.scriptClipModel === 'seedance_2_5' ? 'Higgsfield Seedance 2.5' : st.scriptClipModel}, then the clips are joined into the Short.`),
    // 1 script
    h('h3', '1 · Script (.md)'),
    h('div.box',
      h('div.toolbar',
        h('button.primary', { disabled: shBusy('characters:scan'), onclick: () => call('shorts:script:file') }, sh.source ? 'Load another .md' : 'Choose the .md file'),
        h('button', { disabled: !e?.scenes?.length, onclick: () => call('shorts:script:song') }, e?.song?.url ? 'Replace song' : 'Add a song (optional)'),
        h('span.small.muted', e?.song?.file ? `Song: ${e.song.file.split(/[\\/]/).pop()}` : 'No song: each clip keeps its own sound.')),
      sh.source ? h('div.small', h('b', sh.source.title), ` · ${sh.source.file} · `, h('span.ok', `${scenes.length} scene(s), ${chars.length} character(s)`)) : h('div.small.muted', 'Use the same scene format as the episode scripts: “### Scene 1 — … — 0:00.0–0:06.0 (generate 6s)” with Image Prompt and Video Prompt blocks, and the cast / CHARACTER REFERENCE SHEET blocks.')),
    // 2 characters
    h('h3', '2 · Characters (Higgsfield Elements)'),
    h('div.box', !scenes.length ? h('div.small.muted', 'Load the script first.') : [
      h('div.toolbar', h('button', { disabled: shBusy('characters:scan'), onclick: () => ep('scanCharacters') }, shBusy('characters:scan') ? 'Scanning…' : 'Re-scan elements'),
        h('span.small', charsOk ? h('span.ok', '✓ all characters approved') : h('span.warn', 'Approve every character (or “Use this element”) before images'))),
      h('div.grid', chars.map((c) => {
        const running = shBusy(`char:${c.id}`);
        return h(`div.card${c.approved ? '.approved' : c.hfElement ? '.failed' : ''}`,
          h('header', h('h3', c.name), h('span.right', c.hfElement ? h(`span.pill.${c.approved ? 'ok' : 'warn'}`, `${c.hfElement.name} · ${c.hfMatch}`) : h('span.pill.warn', 'no element'))),
          h('select.wfull', { disabled: running, onchange: (ev) => ep('pickHiggsElement', c.id, ev.target.value || null) },
            h('option', { value: '' }, '— no Higgsfield element —'),
            lib.map((el) => h('option', { value: el.id, selected: c.hfElement?.id === el.id }, el.name))),
          c.sheet?.status === 'running' ? h('div.media', generatingBox(c.sheet, 'character sheet'))
            : c.sheet?.files?.length ? h('div.thumbs', c.sheet.files.map((f) => h('img', { src: `${fileUrl(f)}?v=${c.sheet.at || 0}`, onclick: () => lightbox(f) }))) : h('div.media', 'No element or sheet yet'),
          h('div.row',
            h(c.approved ? 'button.good' : 'button.primary', { disabled: !c.sheet?.files?.length, onclick: () => ep('approveCharacter', c.id, !c.approved) }, c.approved ? 'Approved ✓' : c.hfElement ? 'Use this element' : 'Approve'),
            h('button', { disabled: running, onclick: () => (c.sheet?.files?.length && !confirm('Generate a new sheet on Higgsfield? Uses credits.')) || ep('createSheet', c.id) }, 'Generate sheet')));
      }))]),
    // 3 images
    h('h3', '3 · Scene images (9:16)'),
    h('div.box', !scenes.length ? h('div.small.muted', 'Load the script first.') : [
      h('div.toolbar',
        h('button.primary', { disabled: !charsOk || !imagesMissing.length, onclick: () => confirm(`Generate ${imagesMissing.length} image(s) on Higgsfield? Uses credits.`) && ep('generateImages', imagesMissing.map((x) => x.id)) }, `Generate all missing (${imagesMissing.length})`),
        h('button', { disabled: !imagesToApprove.length, onclick: () => ep('approveImages', imagesToApprove.map((x) => x.id)) }, `Approve all (${imagesToApprove.length})`)),
      h('div.grid.sh-vertical', scenes.map((x) => x.startImage ? reuseCard(x) : h(`div.card${x.imageApproved ? '.approved' : ''}`,
        sceneTitle(x),
        h('div.media', x.image?.status === 'done' ? img(x.image.file) : x.image?.status === 'running' ? generatingBox(x.image, 'image') : statusLine(x.image, 'image', x.imageQueued)),
        h('details', h('summary', 'Image Prompt'), h('textarea', { value: x.imagePrompt, onchange: (ev) => ep('updateScene', x.id, { imagePrompt: ev.target.value }) })),
        h('div.row', h('button', { disabled: shBusy(`image:${x.id}`) || !charsOk, onclick: () => (x.image?.status !== 'done' || confirm('Regenerate? Uses credits.')) && ep('generateImage', x.id) }, x.image?.status === 'done' ? 'Regenerate' : 'Generate'),
          x.image?.status === 'done' ? h(x.imageApproved ? 'button.good' : 'button.primary', { onclick: () => ep('approveImage', x.id, !x.imageApproved) }, x.imageApproved ? 'Approved ✓' : 'Approve') : null,
          statusLine(x.image, 'image', x.imageQueued)))))]),
    // 4 clips
    h('h3', `4 · Clips (${st.scriptClipModel === 'seedance_2_5' ? 'Higgsfield Seedance 2.5' : st.scriptClipModel}, 9:16 ${st.scriptClipResolution})`),
    h('div.box', !scenes.length ? h('div.small.muted', 'Load the script first.') : [
      h('div.toolbar',
        h('button.primary', { disabled: !clipsReady.length, onclick: () => confirm(`Generate ${clipsReady.length} clip(s)? Uses ${/seedance/.test(st.scriptClipModel) ? 'Higgsfield' : 'Kling'} credits.`) && ep('generateClips', clipsReady.map((x) => x.id)) }, `Generate all approved (${clipsReady.length})`),
        h('button', { disabled: !clipsToApprove.length, onclick: () => clipsToApprove.forEach((x) => ep('approveClip', x.id, true)) }, `Approve all (${clipsToApprove.length})`)),
      h('div.grid.sh-vertical', scenes.map((x) => h(`div.card${x.clipApproved ? '.approved' : ''}`,
        sceneTitle(x),
        h('div.media', x.clip?.status === 'done' ? vid(x.clip.file) : x.clip?.status === 'running' ? generatingBox(x.clip, 'clip') : (x.image?.file || x.sourceImage) ? img(x.image?.file || x.sourceImage) : 'No image'),
        h('details', h('summary', 'Video Prompt'), h('textarea', { value: x.videoPrompt, onchange: (ev) => ep('updateScene', x.id, { videoPrompt: ev.target.value }) })),
        h('div.row', h('button', { disabled: !x.imageReady || shBusy(`clip:${x.id}`), onclick: () => (x.clip?.status !== 'done' || confirm('Regenerate? Uses credits.')) && ep('generateClip', x.id) }, x.clip?.status === 'done' ? 'Regenerate' : 'Generate clip'),
          x.clip?.status === 'done' ? h(x.clipApproved ? 'button.good' : 'button.primary', { onclick: () => ep('approveClip', x.id, !x.clipApproved) }, x.clipApproved ? 'Approved ✓' : 'Approve') : null,
          !x.imageReady ? h('span.small.warn', 'Image not approved') : statusLine(x.clip, 'clip', x.clipQueued)))))]),
    // 5 assemble
    h('h3', '5 · Assemble the Short'),
    h('div.box', h('div.toolbar',
      h('button.primary', { disabled: !scenes.length || shBusy('render') || shBusy('final'), onclick: () => (allClips || confirm('Not every clip is approved — scenes without a clip are skipped. Assemble anyway?')) && call('shorts:script:assemble', !allClips) }, r?.status === 'done' ? 'Re-assemble' : 'Assemble 1080×1920'),
      shStatus(r, 'joining the clips in the Higgsfield sandbox'), e?.final?.step && shBusy('final') ? h('span.small.muted', e.final.step) : null)),
    ...shortsTail(sh, s, r, m, 6),
  ];
}

// Preview, details and publish — shared by both kinds of Short (from a long video, or from a .md script).
function shortsTail(sh, s, r, m, n) {
  const acc = s.accounts;
  return [
    // 4. Preview
    h('h3', `${n} · Preview`),
    h('div.box', r?.status !== 'done' ? h('div.small.muted', 'Render the Short to preview it.') : h('div.sh-preview',
      h('div.sh-phone', vid(r.file)),
      h('div',
        h('table', r.checks.map((c) => h('tr', h('td', c.pass ? h('span.ok', '✓') : h('span.err', '✗')), h('td', c.name), h('td.muted', c.detail)))),
        r.strip ? h('div', { class: 'mt' }, img(r.strip)) : null,
        h('div.row', { class: 'mt' }, h('button', { onclick: () => call('open:show', r.file) }, 'Show in folder'), h('span.small.muted', `${r.duration}s · ${r.file}`))))),
    // 5. Details
    h('h3', `${n + 1} · Title, description & hashtags`),
    h('div.box', !m ? h('div.small.muted', 'Written automatically after rendering.') : [
      h('div.toolbar', h('button', { onclick: () => call('shorts:meta:write', true).then(shortsRefresh) }, 'Rewrite with AI (Claude)'), h('button', { onclick: () => call('shorts:meta:write', false).then(shortsRefresh) }, 'Use template'),
        h('span.small.muted', m.by === 'ai' ? 'Written by Claude — check before publishing.' : 'From the template — edit freely.')),
      metaField('Title (YouTube, ≤ 100 characters)', 'title', m.title, { counter: 100 }),
      metaField('YouTube description (with hashtags)', 'description', m.description, { area: true }),
      metaField('YouTube tags (comma separated)', 'tags', (m.tags || []).join(', '), { list: true }),
      metaField('Instagram caption', 'instagram', m.instagram, { area: true }),
      metaField('Facebook caption', 'facebook', m.facebook, { area: true }),
      h('div.row',
        h('label', 'YouTube visibility ', h('select', { onchange: (e) => call('shorts:meta:set', { privacy: e.target.value }) }, ['public', 'unlisted', 'private'].map((x) => h('option', { selected: m.privacy === x }, x)))),
        h('label.check', h('input', { type: 'checkbox', checked: !!m.madeForKids, onchange: (e) => call('shorts:meta:set', { madeForKids: e.target.checked }) }), ' Made for kids (required for children’s content)')),
    ]),
    // 6. Publish
    h('h3', `${n + 2} · Publish`),
    h('div.box', h('div.sh-publish', [
      ['youtube', 'YouTube Shorts', acc.youtube.connected, acc.youtube.channel?.title],
      ['instagram', 'Instagram Reels', acc.meta.connected && !!acc.meta.instagram, acc.meta.instagram ? `@${acc.meta.instagram}` : null],
      ['facebook', 'Facebook Reels', acc.meta.connected, acc.meta.page],
    ].map(([k, label, ok, who]) => {
      const pj = sh.publish?.[k];
      return h('div.sh-pub',
        h('b', label), h('div.small.muted', ok ? `to ${who}` : 'not connected — Shorts settings'),
        pj?.status === 'done' ? h('div', h('span.ok', '✓ Published '), pj.url ? h('button.link', { onclick: () => window.open(pj.url) }, 'Open') : null)
          : h('button.primary', { disabled: !ok || r?.status !== 'done' || !m || shBusy(`publish:${k}`), onclick: () => confirm(`Publish this Short to ${label}${who ? ` (${who})` : ''} now?`) && call('shorts:publish', k) }, shBusy(`publish:${k}`) ? 'Publishing…' : `Publish to ${label.split(' ')[0]}`),
        pj && pj.status !== 'done' ? shStatus(pj, 'publishing') : null);
    }))),
  ];
}

function metaField(label, key, value, { area = false, list = false, counter } = {}) {
  const save = (v) => call('shorts:meta:set', { [key]: list ? v.split(',').map((x) => x.trim()).filter(Boolean) : v });
  const el = area ? h('textarea.short', { value: value || '', spellcheck: 'true', onchange: (e) => save(e.target.value) })
    : h('input.wfull', { value: value || '', spellcheck: 'true', onchange: (e) => save(e.target.value), oninput: counter ? (e) => { e.target.nextSibling.textContent = `${e.target.value.length}/${counter}`; } : null });
  return h('label.sh-field', h('span.small.muted', label), el, counter ? h('span.small.muted', `${(value || '').length}/${counter}`) : null);
}

function playSourceMoment(file, a, b) {
  const v = h('video', { src: fileUrl(file), controls: true, class: 'sh-src' });
  v.addEventListener('loadedmetadata', () => { v.currentTime = a; v.play(); });
  v.addEventListener('timeupdate', () => { if (v.currentTime >= b) v.pause(); });
  $('#sh-src-preview').replaceChildren(v);
}

// ---------------- Shorts settings dialog ----------------
async function openShortsSettings() {
  const s = SH.state || { settings: {}, accounts: { youtube: {}, meta: {} }, root: '' };
  const st = s.settings; const acc = s.accounts;
  const d = $('#shorts-settings');
  const f = (n) => d.querySelector(`[name="${n}"]`);
  f('dir').value = st.dir || s.root || ''; f('hashtags').value = st.hashtags || ''; f('mode').value = st.mode; f('length').value = st.length;
  f('whisperModel').value = st.whisperModel; f('privacy').value = st.privacy; f('categoryId').value = st.categoryId; f('metaModel').value = st.metaModel;
  f('captions').checked = !!st.captions; f('hook').checked = !!st.hook; f('scriptClipModel').value = st.scriptClipModel || 'seedance_2_5'; f('scriptClipResolution').value = st.scriptClipResolution || '1080p'; f('scriptClipAudio').checked = st.scriptClipAudio !== false; f('madeForKids').checked = !!st.madeForKids; f('logoFile').value = st.logoFile || '';
  d.querySelector('#sh-yt-status').textContent = acc.youtube.connected ? `Connected: ${acc.youtube.channel?.title || 'YouTube'}` : acc.youtube.hasClient ? 'Client saved — click Connect YouTube' : 'Not set up';
  d.querySelector('#sh-meta-status').textContent = acc.meta.connected ? `Connected: Page ${acc.meta.page}${acc.meta.instagram ? ` · Instagram @${acc.meta.instagram}` : ' · no Instagram business account linked'}` : 'Not connected';
  d.querySelector('#sh-vidiq-status').textContent = acc.vidiq ? 'Connected' : 'Not connected';
  d.showModal();
}

function wireShortsSettings() {
  const d = $('#shorts-settings');
  const f = (n) => d.querySelector(`[name="${n}"]`);
  const act = async (fn) => { try { SH.state = { ...SH.state, ...(await fn()) }; } catch {} openShortsSettings(); };
  d.querySelector('#sh-dir').addEventListener('click', async () => { const p = await call('shorts:folder'); if (p) f('dir').value = p; });
  d.querySelector('#sh-logo').addEventListener('click', async () => { const p = await call('shorts:logo'); if (p) f('logoFile').value = p; });
  d.querySelector('#sh-yt-save').addEventListener('click', () => act(() => call('shorts:youtube:client', f('ytClientId').value, f('ytClientSecret').value)));
  d.querySelector('#sh-yt-connect').addEventListener('click', () => act(async () => { await call('shorts:youtube:client', f('ytClientId').value || undefined, f('ytClientSecret').value || undefined); return call('shorts:youtube:connect'); }));
  d.querySelector('#sh-yt-out').addEventListener('click', () => act(() => call('shorts:youtube:signout')));
  d.querySelector('#sh-meta-connect').addEventListener('click', () => act(() => call('shorts:meta:connect', f('metaToken').value, f('metaPage').value || undefined)));
  d.querySelector('#sh-meta-out').addEventListener('click', () => act(() => call('shorts:meta:signout')));
  d.querySelector('#sh-vidiq').addEventListener('click', () => act(() => call('shorts:vidiq:connect')));
  d.querySelector('form').addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'save') return;
    await call('shorts:settings:save', {
      dir: f('dir').value.trim(), hashtags: f('hashtags').value.trim(), mode: f('mode').value, length: +f('length').value, whisperModel: f('whisperModel').value,
      privacy: f('privacy').value, categoryId: f('categoryId').value, metaModel: f('metaModel').value.trim(), captions: f('captions').checked, hook: f('hook').checked,
      madeForKids: f('madeForKids').checked, logoFile: f('logoFile').value.trim(), scriptClipModel: f('scriptClipModel').value, scriptClipResolution: f('scriptClipResolution').value, scriptClipAudio: f('scriptClipAudio').checked,
    });
    shortsRefresh();
  });
}
wireShortsSettings();

// Top-bar switch between the two workflows.
$('#btn-shorts').addEventListener('click', () => {
  SH.on = !SH.on;
  document.body.classList.toggle('shorts-mode', SH.on);
  $('#btn-shorts').textContent = SH.on ? '← Script → Video' : 'Shorts Studio';
  $('#btn-settings').textContent = SH.on ? 'Shorts settings' : 'Settings';
  if (SH.on) shortsRefresh(); else render();
});
