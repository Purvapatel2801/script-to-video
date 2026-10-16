// Connects to remote MCP servers (Higgsfield, Kling) over Streamable HTTP with OAuth.
// The OAuth redirect lands on a loopback HTTP server; the browser is opened by the
// host (Electron shell.openExternal) through the `openBrowser` callback.

import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';

export const CALLBACK_PORT = 47823;

export const SERVERS = {
  higgsfield: { label: 'Higgsfield', url: 'https://mcp.higgsfield.ai/mcp' },
  kling: { label: 'Kling', url: 'https://kling.ai/mcp' },
};

class StoredOAuthProvider {
  constructor(key, store, openBrowser) {
    this.key = key;
    this.store = store; // { get(key), set(key, value) }
    this.openBrowser = openBrowser;
  }
  get redirectUrl() {
    return `http://127.0.0.1:${CALLBACK_PORT}/oauth/callback/${this.key}`;
  }
  get clientMetadata() {
    return {
      client_name: 'Script to Video Studio',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  #read() { return this.store.get(`oauth:${this.key}`) || {}; }
  #write(patch) { this.store.set(`oauth:${this.key}`, { ...this.#read(), ...patch }); }
  clientInformation() { return this.#read().client; }
  saveClientInformation(client) { this.#write({ client }); }
  tokens() { return this.#read().tokens; }
  saveTokens(tokens) { this.#write({ tokens }); }
  saveCodeVerifier(codeVerifier) { this.#write({ codeVerifier }); }
  codeVerifier() { return this.#read().codeVerifier; }
  redirectToAuthorization(url) { return this.openBrowser(url.toString()); }
  invalidateCredentials(scope) {
    const cur = this.#read();
    if (scope === 'all') this.store.set(`oauth:${this.key}`, {});
    else if (scope === 'client') this.store.set(`oauth:${this.key}`, { ...cur, client: undefined });
    else if (scope === 'tokens') this.store.set(`oauth:${this.key}`, { ...cur, tokens: undefined });
    else if (scope === 'verifier') this.store.set(`oauth:${this.key}`, { ...cur, codeVerifier: undefined });
  }
}

// Waits for the OAuth redirect for one server and resolves with the auth code.
function waitForAuthCode(key, timeoutMs = 5 * 60_000) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${CALLBACK_PORT}`);
      if (url.pathname !== `/oauth/callback/${key}`) { res.writeHead(404).end(); return; }
      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html><body style="font-family:system-ui;padding:40px">
        <h2>${code ? 'Signed in — you can close this tab.' : 'Sign-in failed.'}</h2>
        <p>${error ? String(error).replace(/[<>&]/g, '') : 'Return to Script to Video Studio.'}</p></body></html>`);
      done();
      code ? resolve(code) : reject(new Error(`OAuth error: ${error || 'no code returned'}`));
    });
    const timer = setTimeout(() => { done(); reject(new Error('Sign-in timed out')); }, timeoutMs);
    function done() { clearTimeout(timer); server.close(); }
    server.on('error', reject);
    server.listen(CALLBACK_PORT, '127.0.0.1');
  });
}

export class McpHub {
  constructor({ store, openBrowser, log = () => {}, getUrls = () => ({}) }) {
    this.store = store;
    this.openBrowser = openBrowser;
    this.log = log;
    this.getUrls = getUrls;
    this.clients = {};
  }

  serverUrl(key) {
    return this.getUrls()?.[key] || SERVERS[key].url;
  }

  status() {
    return Object.fromEntries(Object.keys(SERVERS).map((k) => [k, {
      connected: !!this.clients[k],
      signedIn: !!this.store.get(`oauth:${k}`)?.tokens,
      url: this.serverUrl(k),
    }]));
  }

  async connect(key) {
    if (this.clients[key]) return this.clients[key];
    const provider = new StoredOAuthProvider(key, this.store, this.openBrowser);
    const url = new URL(this.serverUrl(key));
    const makeTransport = () => new StreamableHTTPClientTransport(url, { authProvider: provider });
    const client = new Client({ name: 'script-to-video-studio', version: '1.0.0' });

    let transport = makeTransport();
    // Start listening before the SDK opens the browser so the redirect can't race us.
    let codePromise = null;
    const origOpen = provider.redirectToAuthorization.bind(provider);
    provider.redirectToAuthorization = (authUrl) => {
      codePromise = waitForAuthCode(key);
      codePromise.catch(() => {});
      this.log(`${SERVERS[key].label}: opening browser for sign-in`);
      return origOpen(authUrl);
    };

    try {
      await client.connect(transport);
    } catch (err) {
      if (!(err instanceof UnauthorizedError) || !codePromise) throw err;
      const code = await codePromise;
      await transport.finishAuth(code);
      transport = makeTransport();
      await client.connect(transport);
    }
    this.log(`${SERVERS[key].label}: connected`);
    this.clients[key] = client;
    return client;
  }

  async disconnect(key, { signOut = false } = {}) {
    await this.clients[key]?.close().catch(() => {});
    delete this.clients[key];
    if (signOut) this.store.set(`oauth:${key}`, {});
  }

  // Calls a tool and returns parsed JSON (or raw text). Throws on tool errors.
  async call(key, name, args) {
    const client = await this.connect(key);
    this.log(`→ ${key}.${name} ${JSON.stringify(args).slice(0, 400)}`);
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
    const text = (res.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    this.log(`← ${key}.${name} ${text.slice(0, 600)}`);
    if (res.isError) throw new Error(`${SERVERS[key].label} ${name}: ${text || 'tool error'}`);
    const images = (res.content || []).filter((c) => c.type === 'image').map((c) => ({ base64: c.data, mediaType: c.mimeType }));
    let out;
    if (res.structuredContent) out = res.structuredContent;
    else { try { out = JSON.parse(text); } catch { out = { text }; } }
    if (out === null || typeof out !== 'object') out = { value: out, text };
    if (images.length) Object.defineProperty(out, 'images', { value: images, enumerable: false });
    return out;
  }
}
