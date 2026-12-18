import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { enhancementSetup } from './enhancement-helpers.mjs';
import { fakeGateway, startTestServer, temporary, waitFor } from './helpers.mjs';
import { uiHarness } from './ui-harness.mjs';

test('Runner.cancelAll stops active, queued, and retry-backoff runs across multiple batches without touching completed runs', async t => {
  let firstCall = true;
  const { runner, seen } = await enhancementSetup(t, {
    settings: { transientRetry: true },
    runnerOptions: { retryBackoffMs: 60000 },
    handler({ res, payload, complete }) {
      if (payload.messages?.[0]?.content === 'instant-done') {
        complete('最终答案：21');
        return;
      }
      if (firstCall && payload.messages?.[0]?.content === 'backoff-me') {
        firstCall = false;
        res.writeHead(503);
        res.end('{"error":{"message":"temporary"}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'streaming...' } }] }) + '\n\n');
    },
  });

  const [done] = await runner.submit({ kind: 'pelican', models: [{ id: 'fixture/one' }], prompt: 'instant-done' });
  await waitFor(() => !['queued', 'running'].includes(runner.get(done.id)?.status) && !runner.busy(done.id));
  const doneStatus = runner.get(done.id).status;

  const batchA = await runner.submit({ kind: 'pelican', concurrency: 1, models: [{ id: 'fixture/one' }, { id: 'fixture/two' }], prompt: 'hold-a', timeoutMs: 0 });
  const batchB = await runner.submit({ kind: 'candy', concurrency: 1, models: [{ id: 'fixture/one' }, { id: 'fixture/two' }], timeoutMs: 0 });
  const [backoffRun] = await runner.submit({ kind: 'pelican', models: [{ id: 'fixture/two' }], prompt: 'backoff-me', timeoutMs: 0 });

  await waitFor(() =>
    seen.length >= 4 &&
    runner.queueStatus().queued.some(item => item.runId === backoffRun.id && item.reason === 'retry_backoff')
  );

  const cancelled = await runner.cancelAll();
  assert.equal(cancelled.length, 5);
  assert.ok(cancelled.every(run => run.status === 'cancelled'));
  for (const run of [...batchA, ...batchB, backoffRun]) {
    assert.equal(runner.get(run.id).status, 'cancelled');
  }
  assert.equal(runner.get(done.id).status, doneStatus, 'Completed run must remain untouched');
  assert.equal(runner.queueStatus().queued.length, 0);
  assert.deepEqual(await runner.cancelAll(), [], 'cancelAll is idempotent when nothing is active');
});

test('POST /api/runs/cancel-all requires auth token and stops all active runs', async t => {
  const dir = await temporary(t);
  const upstream = await fakeGateway(t, ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'pending' } }] }) + '\n\n');
  });
  const service = await startTestServer({ port: 0, dataDir: dir, gatewayUrl: upstream.url });
  t.after(() => service.close());

  const page = await (await fetch(service.url)).text();
  const token = page.match(/name="pelican-token" content="([^"]+)"/)[1];
  const headers = { 'x-pelican-token': token, 'content-type': 'application/json' };

  const boot = await (await fetch(service.url + 'api/bootstrap', { headers })).json();
  assert.equal(boot.cancelAllAvailable, true);

  const unauth = await fetch(service.url + 'api/runs/cancel-all', { method: 'POST' });
  assert.equal(unauth.status, 403);

  await fetch(service.url + 'api/runs', { method: 'POST', headers, body: JSON.stringify({ kind: 'candy', concurrency: 1, models: [{ id: 'fixture/one' }, { id: 'fixture/two' }], timeoutMs: 0 }) });
  await fetch(service.url + 'api/runs', { method: 'POST', headers, body: JSON.stringify({ kind: 'pelican', concurrency: 1, models: [{ id: 'fixture/three' }], prompt: 'hold', timeoutMs: 0 }) });
  await waitFor(() => upstream.seen.requests.length >= 2);

  const res = await fetch(service.url + 'api/runs/cancel-all', { method: 'POST', headers });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.runs.length, 3);
  assert.ok(body.runs.every(run => run.status === 'cancelled'));

  const list = await (await fetch(service.url + 'api/runs', { headers })).json();
  assert.ok(list.runs.every(run => run.status === 'cancelled'));
});

test('UI #stop-all reflects active counts across batches, calls cancel-all, restores focus, and supports legacy fallback', async t => {
  const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
  for (const id of ['cancel-all', 'fingerprint-cancel', 'candy-cancel', 'history-cancel']) {
    assert.match(html, new RegExp(`id="${id}"[^>]*class="[^"]*\\bdanger\\b[^"]*\\bbatch-cancel\\b`), `${id} must use prominent danger batch-cancel style`);
  }

  const now = new Date().toISOString();
  const makeRun = (id, batchId, status = 'running', extra = {}) => ({
    id, batchId, kind: 'fingerprint', model: `fixture/${id}`, modelName: id, provider: 'fixture', providerName: 'Fixture',
    status, createdAt: now, startedAt: status === 'running' ? now : null,
    fingerprint: { samples: [0, 1, 2].map(() => ({ state: status === 'running' ? 'waiting' : 'queued', count: 0, expectedCount: 300 })), completed: 0, valid: 0 },
    ...extra,
  });

  let streamCtrl;
  const calls = [];
  const activeBatch = [
    makeRun('11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'running'),
    makeRun('22222222-2222-4222-8222-222222222222', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'queued'),
  ];
  const ui = await uiHarness({
    request: async (path, options = {}) => {
      calls.push(path);
      if (path === 'api/bootstrap') return Response.json({ models: [], runs: [], defaultPrompt: 'test', batchCancel: true, cancelAllAvailable: true });
      if (path === 'api/events') return new Response(new ReadableStream({ start(c) { streamCtrl = c; } }));
      if (path === 'api/runs/cancel-all' && options.method === 'POST') {
        return Response.json({
          runs: [...activeBatch, makeRun('33333333-3333-4333-8333-333333333333', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'running')].map(r => ({ ...r, status: 'cancelled' })),
        });
      }
      return Response.json({});
    },
  });
  const send = (name, data) => streamCtrl.enqueue(new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
  await waitFor(() => !ui.elements.get('generate').disabled && streamCtrl);
  t.after(() => streamCtrl.close());

  const stopAll = ui.elements.get('stop-all');
  const stopLabel = ui.elements.get('stop-all-label');
  assert.equal(stopAll.hidden, true);

  for (const r of activeBatch) send('run', { run: r });
  await waitFor(() => !stopAll.hidden);
  assert.equal(stopLabel.textContent, '停止检测 (2)');

  send('run', { run: makeRun('33333333-3333-4333-8333-333333333333', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'running') });
  await waitFor(() => stopLabel.textContent === '停止全部 (3)');

  stopAll.focus();
  await stopAll.fire('click');
  await waitFor(() => stopAll.hidden);
  assert.ok(calls.includes('api/runs/cancel-all'));
  assert.equal(ui.document.activeElement, ui.elements.get('generate'));

  // Legacy backend without cancelAllAvailable falls back to batch cancel + per-run cancel
  let legacyCtrl;
  const legacyCalls = [];
  const legacyUi = await uiHarness({
    request: async (path, options = {}) => {
      legacyCalls.push(`${options.method || 'GET'} ${path}`);
      if (path === 'api/bootstrap') return Response.json({
        models: [],
        runs: [
          makeRun('44444444-4444-4444-8444-444444444444', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'running'),
          makeRun('55555555-5555-4555-8555-555555555555', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'running', { source: 'automatic' }),
        ],
        defaultPrompt: 'test',
        batchCancel: true,
        cancelAllAvailable: false,
      });
      if (path === 'api/events') return new Response(new ReadableStream({ start(c) { legacyCtrl = c; } }));
      if (path === 'api/batches/cccccccc-cccc-4ccc-8ccc-cccccccccccc/cancel') {
        return Response.json({ runs: [makeRun('44444444-4444-4444-8444-444444444444', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'cancelled')] });
      }
      if (path === 'api/runs/55555555-5555-4555-8555-555555555555/cancel') {
        return Response.json(makeRun('55555555-5555-4555-8555-555555555555', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'cancelled', { source: 'automatic' }));
      }
      return Response.json({});
    },
  });
  await waitFor(() => !legacyUi.elements.get('stop-all').hidden && legacyCtrl);
  t.after(() => legacyCtrl.close());
  assert.equal(legacyUi.elements.get('stop-all-label').textContent, '停止全部 (2)');
  await legacyUi.elements.get('stop-all').fire('click');
  await waitFor(() => legacyUi.elements.get('stop-all').hidden);
  assert.ok(legacyCalls.includes('POST api/batches/cccccccc-cccc-4ccc-8ccc-cccccccccccc/cancel'));
  assert.ok(legacyCalls.includes('POST api/runs/55555555-5555-4555-8555-555555555555/cancel'));
});
