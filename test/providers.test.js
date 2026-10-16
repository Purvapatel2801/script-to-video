import test from 'node:test';
import assert from 'node:assert/strict';
import { Generator, pickMediaUrl, findStatus } from '../src/providers.js';

function fakeHub(responses) {
  const calls = [];
  return {
    calls,
    async call(server, tool, args) {
      calls.push({ server, tool, args });
      const r = responses[`${server}.${tool}`];
      return typeof r === 'function' ? r(args, calls) : r;
    },
  };
}

test('status and URL extraction', () => {
  assert.equal(findStatus({ jobs: [{ status: 'completed' }] }), 'done');
  assert.equal(findStatus({ task: { status: 'processing' } }), 'pending');
  assert.equal(findStatus({ status: 'failed' }), 'failed');
  assert.equal(pickMediaUrl({ cover: 'https://x/c.jpg', url: 'https://x/v.mp4', urlWithoutWatermark: 'https://x/clean.mp4' }, 'video'), 'https://x/clean.mp4');
  assert.equal(pickMediaUrl({ results: [{ raw: { url: 'https://cdn/a.png' } }] }, 'image'), 'https://cdn/a.png');
});

test('waits: Higgsfield jobs_wait and Kling query_tasks polling', async () => {
  let polls = 0;
  const hub = fakeHub({
    'higgsfield.jobs_wait': () => (++polls < 2
      ? { all_terminal: false, poll_after_seconds: 0, jobs: [{ index: 0, status: 'in_progress' }] }
      : { all_terminal: true, jobs: [{ index: 0, status: 'completed', result: { url: 'https://cdn.hf/img.png' } }] }),
    'kling.query_tasks': { status: 'succeed', works: [{ url: 'https://kling/v.mp4', urlWithoutWatermark: 'https://kling/clean.mp4', cover: 'https://kling/c.jpg' }] },
  });
  const gen = new Generator(hub, { pollSeconds: 0 });
  assert.equal(await gen.higgsWait('job-1', 'image', () => {}), 'https://cdn.hf/img.png');
  assert.equal(await gen.klingWait('g-1', 'video', () => {}), 'https://kling/clean.mp4');
});

test('failed jobs surface an error', async () => {
  const hub = fakeHub({ 'kling.query_tasks': { status: 'failed', message: 'content moderation' } });
  const gen = new Generator(hub, { pollSeconds: 0 });
  await assert.rejects(gen.klingWait('k1', 'video', () => {}), /Kling task failed/);
});
