import test from 'node:test';
import assert from 'node:assert/strict';
import { Sandbox } from '../src/sandbox.js';

test('sandbox jobs start with background:true (a shell & job would hit the 30s timeout)', async () => {
  const calls = [];
  const hub = { async call(server, tool, args) {
    calls.push(args);
    if (args.background) return { pid: 1, log_path: '/x.log', status_path: '/x.exit' };
    if (/cat exit_code/.test(args.command)) return { stdout: '0\n---\nOK 12 words\n' };
    return { stdout: 'ok\n' };
  } };
  const sb = new Sandbox(hub);
  global.setTimeout = ((orig) => (fn, ms) => orig(fn, 0))(global.setTimeout); // skip the 5s poll wait
  const job = await sb.runJob('transcribe', 'transcribe.py', ['https://cdn/song.mp3', 'transcript.json', 'small']);
  const start = calls.find((c) => c.background);
  assert.ok(start, 'job launched in background mode');
  assert.ok(!('timeout_seconds' in start));
  assert.match(start.command, /python3 transcribe\.py 'https:\/\/cdn\/song\.mp3' 'transcript\.json' 'small' > out\.log 2>&1; echo \$\? > exit_code$/);
  assert.ok(!calls.some((c) => /&\s*echo started/.test(c.command)), 'no shell-backgrounded launch');
  assert.match(job.log, /OK 12 words/);
});
