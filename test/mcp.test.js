import test from 'node:test';
import assert from 'node:assert/strict';
import { McpHub, isRateLimit } from '../src/mcp.js';

test('Kling "too many requests" is retried, then succeeds', async () => {
  const hub = new McpHub({ store: {}, openBrowser: () => {} });
  hub.secondMs = 1;
  let n = 0;
  hub.connect = async () => ({ callTool: async () => (++n < 3
    ? { isError: true, content: [{ type: 'text', text: 'Kling MCP is handling too many requests right now. Please slow down and retry shortly.' }] }
    : { content: [{ type: 'text', text: '{"url":"https://kling/x.png"}' }] }) });
  const waits = [];
  hub.onWait = (k, name, s) => waits.push(s);
  const out = await hub.call('kling', 'file_upload', {});
  assert.equal(out.url, 'https://kling/x.png');
  assert.equal(n, 3);
  assert.deepEqual(waits, [10, 20]);
});

test('other errors are not retried', async () => {
  const hub = new McpHub({ store: {}, openBrowser: () => {} });
  let n = 0;
  hub.connect = async () => ({ callTool: async () => { n++; return { isError: true, content: [{ type: 'text', text: 'invalid prompt' }] }; } });
  await assert.rejects(hub.call('higgsfield', 'generate_image', {}), /invalid prompt/);
  assert.equal(n, 1);
  assert.equal(isRateLimit('HTTP 429'), true);
});
