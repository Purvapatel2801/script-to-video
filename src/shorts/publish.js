// Publishing a finished Short to YouTube (Data API v3), Instagram (Reels via the Instagram Graph API) and a
// Facebook Page (Reels Publishing API). Each platform is published separately, on request.
//
// YouTube: Google OAuth "Desktop app" client (client ID + secret) with PKCE on a loopback port; tokens kept in
// the app's encrypted config. Meta: a long-lived user access token with pages_show_list, pages_read_engagement,
// pages_manage_posts, instagram_basic and instagram_content_publish; the Page token and the linked Instagram
// business account are looked up from it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';

export const GOOGLE_PORT = 47824;
const GOOGLE_SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'];
export const GRAPH = 'https://graph.facebook.com/v21.0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function json(res, what) {
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok || body.error) {
    const msg = body.error?.message || body.error_description || (typeof body.error === 'string' ? body.error : '') || text.slice(0, 300);
    throw new Error(`${what} failed (${res.status}): ${msg}`);
  }
  return body;
}

// ---------------- YouTube ----------------
export class YouTube {
  constructor({ store, openBrowser, log = () => {} }) {
    this.store = store; // get/set on the encrypted app config
    this.openBrowser = openBrowser;
    this.log = log;
  }

  get creds() { return this.store.get('shorts:google') || {}; }
  connected() { return !!this.creds.tokens?.refresh_token; }

  // Desktop-app OAuth with PKCE on 127.0.0.1:GOOGLE_PORT.
  async signIn() {
    const { clientId, clientSecret } = this.creds;
    if (!clientId) throw new Error('Add your Google OAuth client ID (Desktop app) in Shorts settings first.');
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(12).toString('hex');
    const redirect = `http://127.0.0.1:${GOOGLE_PORT}/callback`;
    const code = await new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const u = new URL(req.url, redirect);
        if (u.pathname !== '/callback') { res.writeHead(404).end(); return; }
        const ok = u.searchParams.get('state') === state && u.searchParams.get('code');
        res.writeHead(200, { 'Content-Type': 'text/html' }).end(ok ? '<h2>YouTube connected — you can close this tab.</h2>' : '<h2>Sign-in failed.</h2>');
        server.close();
        ok ? resolve(u.searchParams.get('code')) : reject(new Error(u.searchParams.get('error') || 'Google sign-in failed'));
      });
      server.on('error', reject);
      server.listen(GOOGLE_PORT, '127.0.0.1', () => {
        const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        Object.entries({ client_id: clientId, redirect_uri: redirect, response_type: 'code', scope: GOOGLE_SCOPES.join(' '), access_type: 'offline',
          prompt: 'consent', code_challenge: challenge, code_challenge_method: 'S256', state }).forEach(([k, v]) => auth.searchParams.set(k, v));
        this.openBrowser(auth.toString());
      });
      setTimeout(() => { server.close(); reject(new Error('Google sign-in timed out')); }, 5 * 60_000);
    });
    const tok = await json(await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret || '', redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: verifier }),
    }), 'Google token exchange');
    this.store.set('shorts:google', { ...this.creds, tokens: { ...tok, obtained: Date.now() } });
    const ch = await this.channel();
    this.log(`YouTube connected: ${ch?.title || 'channel'}`);
    return ch;
  }

  signOut() { this.store.set('shorts:google', { ...this.creds, tokens: null, channel: null }); }

  async token() {
    const c = this.creds;
    if (!c.tokens?.refresh_token) throw new Error('Connect YouTube first (Shorts settings → Connect YouTube).');
    if (c.tokens.access_token && Date.now() < c.tokens.obtained + (c.tokens.expires_in - 120) * 1000) return c.tokens.access_token;
    const tok = await json(await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret || '', refresh_token: c.tokens.refresh_token, grant_type: 'refresh_token' }),
    }), 'Google token refresh');
    this.store.set('shorts:google', { ...c, tokens: { ...c.tokens, ...tok, obtained: Date.now() } });
    return tok.access_token;
  }

  async api(path, opts = {}) {
    const res = await fetch(`https://www.googleapis.com/youtube/v3/${path}`, { ...opts, headers: { Authorization: `Bearer ${await this.token()}`, ...(opts.headers || {}) } });
    return json(res, `YouTube ${path.split('?')[0]}`);
  }

  async channel() {
    const r = await this.api('channels?part=snippet,contentDetails&mine=true');
    const c = r.items?.[0];
    if (!c) return null;
    const channel = { id: c.id, title: c.snippet.title, uploads: c.contentDetails.relatedPlaylists.uploads };
    this.store.set('shorts:google', { ...this.creds, channel });
    return channel;
  }

  // Latest long videos on the connected channel (Shorts are skipped by length later, when the duration is known).
  async myVideos(limit = 25) {
    const ch = this.creds.channel || await this.channel();
    if (!ch) return [];
    const pl = await this.api(`playlistItems?part=contentDetails&maxResults=${Math.min(50, limit)}&playlistId=${ch.uploads}`);
    const ids = (pl.items || []).map((i) => i.contentDetails.videoId);
    if (!ids.length) return [];
    const v = await this.api(`videos?part=snippet,contentDetails,statistics&id=${ids.join(',')}`);
    return (v.items || []).map((x) => ({
      id: x.id, url: `https://www.youtube.com/watch?v=${x.id}`, title: x.snippet.title, description: x.snippet.description,
      tags: x.snippet.tags || [], publishedAt: x.snippet.publishedAt, thumb: x.snippet.thumbnails?.medium?.url,
      seconds: isoSeconds(x.contentDetails.duration), views: +(x.statistics?.viewCount || 0),
    }));
  }

  // Resumable upload of a local MP4. A vertical video up to 3 minutes is published as a Short.
  async upload(file, { title, description, tags = [], privacy = 'public', madeForKids = true, categoryId = '10', publishAt } = {}) {
    const size = fs.statSync(file).size;
    const meta = {
      snippet: { title: title.slice(0, 100), description: description.slice(0, 5000), tags: tags.slice(0, 30), categoryId },
      status: { privacyStatus: publishAt ? 'private' : privacy, selfDeclaredMadeForKids: !!madeForKids, ...(publishAt ? { publishAt } : {}) },
    };
    const start = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
      method: 'POST',
      headers: { Authorization: `Bearer ${await this.token()}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'video/mp4', 'X-Upload-Content-Length': String(size) },
      body: JSON.stringify(meta),
    });
    if (!start.ok) await json(start, 'YouTube upload start');
    const location = start.headers.get('location');
    if (!location) throw new Error('YouTube did not return an upload address.');
    this.log(`YouTube: uploading ${(size / 1e6).toFixed(1)} MB…`);
    const put = await fetch(location, { method: 'PUT', headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(size) }, body: fs.readFileSync(file) });
    const v = await json(put, 'YouTube upload');
    return { id: v.id, url: `https://www.youtube.com/shorts/${v.id}`, status: v.status?.uploadStatus };
  }
}

export function isoSeconds(iso) {
  const m = String(iso || '').match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/);
  if (!m) return 0;
  return (+(m[1] || 0)) * 86400 + (+(m[2] || 0)) * 3600 + (+(m[3] || 0)) * 60 + (+(m[4] || 0));
}

// ---------------- Meta (Instagram + Facebook Page) ----------------
export class Meta {
  constructor({ store, log = () => {} }) {
    this.store = store;
    this.log = log;
  }

  get creds() { return this.store.get('shorts:meta') || {}; }
  connected() { return !!this.creds.pageToken; }

  // Uses a user access token to find the Page (and its Instagram business account) and keeps the Page token.
  async connect(userToken, pageId) {
    if (!userToken) throw new Error('Paste a Meta user access token first.');
    const r = await json(await fetch(`${GRAPH}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&access_token=${encodeURIComponent(userToken)}`), 'Facebook Pages lookup');
    const pages = r.data || [];
    if (!pages.length) throw new Error('This token sees no Facebook Pages. It needs pages_show_list and must belong to a Page admin.');
    const page = pages.find((p) => p.id === pageId) || pages[0];
    const creds = { pageId: page.id, pageName: page.name, pageToken: page.access_token, igId: page.instagram_business_account?.id || null,
      igUsername: page.instagram_business_account?.username || null, pages: pages.map((p) => ({ id: p.id, name: p.name })) };
    this.store.set('shorts:meta', creds);
    this.log(`Meta connected: Page ${page.name}${creds.igId ? `, Instagram @${creds.igUsername}` : ' (no Instagram business account linked)'}`);
    return creds;
  }

  signOut() { this.store.set('shorts:meta', {}); }

  // Instagram Reel from a public video URL: create container → wait until FINISHED → publish.
  async publishInstagram(videoUrl, caption, { onStatus = () => {}, timeoutMs = 10 * 60_000 } = {}) {
    const { igId, pageToken } = this.creds;
    if (!igId) throw new Error('No Instagram business account is linked to the connected Facebook Page.');
    const q = new URLSearchParams({ media_type: 'REELS', video_url: videoUrl, caption, share_to_feed: 'true', access_token: pageToken });
    const c = await json(await fetch(`${GRAPH}/${igId}/media`, { method: 'POST', body: q }), 'Instagram container');
    const until = Date.now() + timeoutMs;
    for (;;) {
      const s = await json(await fetch(`${GRAPH}/${c.id}?fields=status_code,status&access_token=${encodeURIComponent(pageToken)}`), 'Instagram status');
      onStatus(s.status_code);
      if (s.status_code === 'FINISHED') break;
      if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram could not process the video: ${s.status || s.status_code}`);
      if (Date.now() > until) throw new Error('Instagram is still processing the video — try Publish again later.');
      await sleep(5000);
    }
    const p = await json(await fetch(`${GRAPH}/${igId}/media_publish`, { method: 'POST', body: new URLSearchParams({ creation_id: c.id, access_token: pageToken }) }), 'Instagram publish');
    const info = await json(await fetch(`${GRAPH}/${p.id}?fields=permalink&access_token=${encodeURIComponent(pageToken)}`), 'Instagram permalink').catch(() => ({}));
    return { id: p.id, url: info.permalink || null };
  }

  // Facebook Page Reel from a public video URL: start → hosted-file upload → finish (publish).
  async publishFacebook(videoUrl, description, { title } = {}) {
    const { pageId, pageToken } = this.creds;
    if (!pageToken) throw new Error('Connect Facebook / Instagram first (Shorts settings).');
    const s = await json(await fetch(`${GRAPH}/${pageId}/video_reels`, { method: 'POST', body: new URLSearchParams({ upload_phase: 'start', access_token: pageToken }) }), 'Facebook Reel start');
    await json(await fetch(`https://rupload.facebook.com/video-upload/v21.0/${s.video_id}`, { method: 'POST', headers: { Authorization: `OAuth ${pageToken}`, file_url: videoUrl } }), 'Facebook Reel upload');
    const f = await json(await fetch(`${GRAPH}/${pageId}/video_reels`, { method: 'POST', body: new URLSearchParams({
      upload_phase: 'finish', video_id: s.video_id, video_state: 'PUBLISHED', description, ...(title ? { title } : {}), access_token: pageToken }) }), 'Facebook Reel publish');
    if (f.success === false) throw new Error('Facebook did not accept the Reel.');
    return { id: s.video_id, url: `https://www.facebook.com/reel/${s.video_id}` };
  }
}
