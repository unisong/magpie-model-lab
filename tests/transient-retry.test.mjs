import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { enhancementSetup } from './enhancement-helpers.mjs';
import { FIXTURE_HTML, waitFor, temporary } from './helpers.mjs';
import { uiHarness } from './ui-harness.mjs';
import { createLabTools } from '../ui/lab-tools.mjs';
import { Settings } from '../lib/settings.mjs';
import { ConfigTransfer } from '../lib/config-transfer.mjs';
import { QueuePolicy, DEFAULT_QUEUE, queuePolicyHash } from '../lib/queue-policy.mjs';
import { failureInfo, requestDiagnosticReport } from '../lib/diagnostics.mjs';
import { isTransientRetryable, isTransientStreamErrorMessage, normalizeTransientRetry } from '../lib/transient-retry.mjs';

function fakeFingerprintBank() {
  return {
    async load() {
      return {
        meta: { builtAt: '2026-12-01T00:00:00Z', sha256: 'a'.repeat(64), modelCount: 1, sdkVersion: '0.2.0' },
        detector: {
          analyze(samples) {
            return {
              decision: samples.length >= 3 ? 'scored' : 'unscorable',
              family_prediction_name: 'Fixture',
              probability: 0.92,
              results: [{ model: 'fixture/one', display_name: 'Fixture One', probability: 0.92, score: 1 }],
            };
          },
        },
      };
    },
    async close() {},
  };
}

const FINGERPRINT_NUMBERS = Array.from({ length: 350 }, (_, i) => i + 1).join(', ');

test('transient-retry helper validates settings and classifies retryable vs non-retryable failures', () => {
  assert.equal(normalizeTransientRetry(undefined), false);
  assert.equal(normalizeTransientRetry(false), false);
  assert.equal(normalizeTransientRetry(true), true);
  assert.throws(() => normalizeTransientRetry('yes'), /瞬时异常重试开关无效/);

  const okControl = { fetchCalled: true, reason: '', abort: new AbortController() };
  assert.equal(isTransientRetryable({ upstreamStatus: 429 }, okControl), true);
  assert.equal(isTransientRetryable({ upstreamStatus: 503 }, okControl), true);
  assert.equal(isTransientRetryable({ upstreamStatus: 502 }, okControl), true);
  assert.equal(isTransientRetryable({ upstreamStatus: 504 }, okControl), true);
  assert.equal(isTransientRetryable({ upstreamStatus: 408 }, okControl), true);
  assert.equal(isTransientRetryable(new TypeError('fetch failed'), okControl), true);
  assert.equal(isTransientRetryable(Object.assign(new Error('reset'), { code: 'ECONNRESET' }), okControl), true);
  assert.equal(isTransientRetryable(Object.assign(new Error('h2'), { code: 'ERR_HTTP2_STREAM_ERROR' }), okControl), true);
  assert.equal(isTransientRetryable(Object.assign(new Error('Upstream HTTP/2 stream failed'), { status: 502 }), okControl), true);
  assert.equal(isTransientRetryable(Object.assign(new Error('Responses 请求失败：Upstream HTTP/2 stream failed'), { status: 502 }), okControl), true);
  assert.equal(isTransientRetryable(Object.assign(new Error('stream error: stream ID 7; INTERNAL_ERROR'), { status: 502 }), okControl), true);
  assert.equal(isTransientStreamErrorMessage('upstream prematurely closed connection'), true);
  assert.equal(isTransientStreamErrorMessage('unexpected EOF'), true);

  assert.equal(isTransientRetryable({ upstreamStatus: 401 }, okControl), false);
  assert.equal(isTransientRetryable({ upstreamStatus: 401, message: 'Upstream HTTP/2 stream failed' }, okControl), false);
  assert.equal(isTransientRetryable({ upstreamStatus: 403 }, okControl), false);
  assert.equal(isTransientRetryable({ upstreamStatus: 400 }, okControl), false);
  assert.equal(isTransientRetryable(Object.assign(new Error('模型拒绝了生成请求'), { status: 502 }), okControl), false);
  assert.equal(isTransientRetryable(Object.assign(new Error('Account terminated'), { status: 502 }), okControl), false);
  assert.equal(isTransientRetryable(Object.assign(new Error('Synthetic SSE error'), { status: 502 }), okControl), false);
  assert.equal(isTransientRetryable({ upstreamStatus: 503 }, { ...okControl, fetchCalled: false }), false);
  assert.equal(isTransientRetryable({ upstreamStatus: 503 }, { ...okControl, reason: 'timeout' }), false);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(isTransientRetryable({ upstreamStatus: 503 }, { fetchCalled: true, reason: '', abort: aborted }), false);
});

test('default off (transientRetry=false) performs zero retries on 429, 503, and premature SSE drop', async t => {
  let mode = '429';
  const { runner, seen } = await enhancementSetup(t, {
    runnerOptions: { retryBackoffMs: 10 },
    handler({ res }) {
      if (mode === '429') { res.writeHead(429, { 'retry-after': '1' }); res.end('{"error":{"message":"rate limited"}}'); return; }
      if (mode === '503') { res.writeHead(503); res.end('{"error":{"message":"unavailable"}}'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'partial' } }] }) + '\n\n');
      res.end();
    },
  });

  for (const current of ['429', '503', 'drop']) {
    mode = current;
    const before = seen.length;
    const [run] = await runner.submit({ kind: 'candy', models: [{ id: 'fixture/one' }] });
    await waitFor(() => runner.get(run.id)?.status === 'error' && !runner.busy(run.id));
    const saved = await runner.read(run.id);
    assert.equal(seen.length - before, 1, `mode=${current} must not retry when disabled`);
    assert.equal(saved.retryCount, undefined);
    assert.equal(saved.physicalRequests.length, 1);
    if (current === '429') runner.queuePolicy.cooldowns.clear();
  }
  assert.equal(runner.usage.summary().knownRequests, 3);
});

test('enabled transientRetry retries HTTP 429 once after cooldown, succeeds, and counts 2 physical requests in UsageLedger', async t => {
  let now = Date.parse('2026-12-16T01:00:00Z');
  let calls = 0;
  const { runner, seen } = await enhancementSetup(t, {
    settings: { transientRetry: true },
    runnerOptions: { retryBackoffMs: 15 },
    handler({ res, complete }) {
      calls++;
      if (calls === 1) {
        res.writeHead(429, { 'retry-after': '1' });
        res.end('{"error":{"message":"too many requests"}}');
        return;
      }
      complete('最终答案：21');
    },
  });
  runner.queuePolicy.now = () => now;
  runner.queuePolicy.nextDelay = () => 15;

  const [run] = await runner.submit({ kind: 'candy', models: [{ id: 'fixture/one' }] });
  await waitFor(() => runner.queueStatus().queued.length === 1 && runner.get(run.id)?.retryCount === 1);
  assert.equal(runner.queueStatus().queued[0].reason, 'cooldown');
  assert.equal(seen.length, 1);

  now += 2000;
  runner.pump();
  await waitFor(() => runner.get(run.id)?.status === 'completed' && !runner.busy(run.id));
  const saved = await runner.read(run.id);
  assert.equal(seen.length, 2);
  assert.equal(saved.retryCount, 1);
  assert.equal(saved.candy.answer, 21);
  assert.equal(saved.candy.verdict, 'match');
  assert.equal(saved.physicalRequests.length, 2);
  assert.ok(saved.physicalRequests.every(item => item.state === 'started'));
  assert.equal(runner.usage.summary().knownRequests, 2);
  assert.equal(requestDiagnosticReport(saved).retryCount, 1);
});

test('enabled transientRetry retries HTTP 503 and ECONNRESET/fetch-failed transport errors once and succeeds', async t => {
  let calls = 0;
  const { runner, seen } = await enhancementSetup(t, {
    settings: { transientRetry: true },
    runnerOptions: { retryBackoffMs: 15 },
    handler({ req, res, complete }) {
      calls++;
      if (calls === 1) { res.writeHead(503); res.end('{"error":{"message":"bad gateway"}}'); return; }
      if (calls === 3) { req.socket.destroy(); return; }
      complete(FIXTURE_HTML);
    },
  });

  const [r1] = await runner.submit({ kind: 'pelican', models: [{ id: 'fixture/one' }], prompt: 'test 503' });
  await waitFor(() => runner.get(r1.id)?.status === 'completed' && !runner.busy(r1.id));
  const saved1 = await runner.read(r1.id);
  assert.equal(saved1.retryCount, 1);
  assert.equal(saved1.physicalRequests.length, 2);

  const [r2] = await runner.submit({ kind: 'pelican', models: [{ id: 'fixture/one' }], prompt: 'test reset' });
  await waitFor(() => runner.get(r2.id)?.status === 'completed' && !runner.busy(r2.id));
  const saved2 = await runner.read(r2.id);
  assert.equal(saved2.retryCount, 1);
  assert.equal(seen.length, 4);
});

test('premature SSE disconnect resets partial content/reasoning cleanly before Attempt 2 and removes stale reasoning file', async t => {
  let calls = 0;
  const { runner, store } = await enhancementSetup(t, {
    settings: { transientRetry: true },
    runnerOptions: { retryBackoffMs: 15 },
    handler({ res }) {
      calls++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (calls === 1) {
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'FIRST_ATTEMPT_THOUGHT', content: 'FIRST_ATTEMPT_PARTIAL' } }] }) + '\n\n');
        res.end();
        return;
      }
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: FIXTURE_HTML }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } }) + '\n\ndata: [DONE]\n\n');
    },
  });

  const [run] = await runner.submit({ kind: 'pelican', models: [{ id: 'fixture/one' }], prompt: 'test drop' });
  await waitFor(() => runner.get(run.id)?.status === 'completed' && !runner.busy(run.id));
  const saved = await runner.read(run.id);
  assert.equal(calls, 2);
  assert.equal(saved.retryCount, 1);
  assert.equal(saved.content, FIXTURE_HTML);
  assert.equal(saved.reasoning, '');
  assert.ok(!saved.content.includes('FIRST_ATTEMPT_PARTIAL'));
  assert.equal(existsSync(join(store.dir, run.id, 'reasoning.txt')), false);
});

test('mid-stream SSE Upstream HTTP/2 stream failed retries once cleanly, classifies as connection on final failure, and skips permanent SSE errors', async t => {
  let mode = 'recover';
  let calls = 0;
  const { runner, seen } = await enhancementSetup(t, {
    settings: { transientRetry: true },
    runnerOptions: { retryBackoffMs: 15 },
    handler({ res }) {
      calls++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (mode === 'recover' && calls === 1) {
        res.write('data: ' + JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '<!doctype html><style>partial' }) + '\n\n');
        res.end('event: error\ndata: ' + JSON.stringify({ error: { message: 'Upstream HTTP/2 stream failed' } }) + '\n\n');
        return;
      }
      if (mode === 'recover') {
        res.end('data: ' + JSON.stringify({
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: FIXTURE_HTML }] }],
            usage: { input_tokens: 12, output_tokens: 34, total_tokens: 46 },
          },
        }) + '\n\n');
        return;
      }
      if (mode === 'always-h2') {
        res.write('data: ' + JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '<!doctype html><style>cut' }) + '\n\n');
        res.end('event: error\ndata: ' + JSON.stringify({ error: { message: 'Upstream HTTP/2 stream failed' } }) + '\n\n');
        return;
      }
      res.end('event: error\ndata: ' + JSON.stringify({ error: { message: 'Invalid model quota' } }) + '\n\n');
    },
  });

  const [recovered] = await runner.submit({ kind: 'pelican', api: 'responses', models: [{ id: 'fixture/one' }], prompt: 'h2 recover' });
  await waitFor(() => runner.get(recovered.id)?.status === 'completed' && !runner.busy(recovered.id));
  const savedRecovered = await runner.read(recovered.id);
  assert.equal(calls, 2);
  assert.equal(savedRecovered.retryCount, 1);
  assert.equal(savedRecovered.content, FIXTURE_HTML);
  assert.equal(savedRecovered.physicalRequests.length, 2);

  mode = 'always-h2';
  const beforeFail = seen.length;
  const [failed] = await runner.submit({ kind: 'pelican', api: 'responses', models: [{ id: 'fixture/one' }], prompt: 'h2 persist' });
  await waitFor(() => runner.get(failed.id)?.status === 'error' && !runner.busy(failed.id));
  const savedFailed = await runner.read(failed.id);
  assert.equal(seen.length - beforeFail, 2);
  assert.equal(savedFailed.retryCount, 1);
  assert.equal(savedFailed.error, 'Upstream HTTP/2 stream failed');
  assert.equal(failureInfo(savedFailed)?.code, 'connection');
  assert.equal(failureInfo(savedFailed)?.label, '响应中断');

  mode = 'permanent';
  const beforePermanent = seen.length;
  const [permanent] = await runner.submit({ kind: 'pelican', api: 'responses', models: [{ id: 'fixture/one' }], prompt: 'sse permanent' });
  await waitFor(() => runner.get(permanent.id)?.status === 'error' && !runner.busy(permanent.id));
  const savedPermanent = await runner.read(permanent.id);
  assert.equal(seen.length - beforePermanent, 1);
  assert.equal(savedPermanent.retryCount, undefined);
  assert.equal(failureInfo(savedPermanent)?.code, 'request');
});

test('enabled transientRetry stops after 1 retry when both attempts fail (never loops)', async t => {
  const { runner, seen } = await enhancementSetup(t, {
    settings: { transientRetry: true },
    runnerOptions: { retryBackoffMs: 15 },
    handler({ res }) {
      res.writeHead(503);
      res.end('{"error":{"message":"still down"}}');
    },
  });

  const [run] = await runner.submit({ kind: 'candy', models: [{ id: 'fixture/one' }] });
  await waitFor(() => runner.get(run.id)?.status === 'error' && !runner.busy(run.id));
  const saved = await runner.read(run.id);
  assert.equal(seen.length, 2);
  assert.equal(saved.retryCount, 1);
  assert.equal(saved.upstreamStatus, 503);
  assert.equal(saved.physicalRequests.length, 2);
});

test('non-retryable errors (401, 403, 400, model refusal, timeout, cancel) never retry even when enabled', async t => {
  let mode = '401';
  const { runner, seen } = await enhancementSetup(t, {
    settings: { transientRetry: true },
    runnerOptions: { retryBackoffMs: 10 },
    handler({ res }) {
      if (['401', '403', '400'].includes(mode)) {
        res.writeHead(Number(mode));
        res.end('{"error":{"message":"permanent"}}');
        return;
      }
      if (mode === 'refusal') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify({ choices: [{ delta: { refusal: 'cannot comply' } }] }) + '\n\ndata: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'waiting' } }] }) + '\n\n');
    },
  });

  for (const current of ['401', '403', '400', 'refusal']) {
    mode = current;
    const before = seen.length;
    const [run] = await runner.submit({ kind: 'candy', models: [{ id: 'fixture/one' }] });
    await waitFor(() => runner.get(run.id)?.status === 'error' && !runner.busy(run.id));
    assert.equal(seen.length - before, 1, `mode=${current} must not retry`);
    assert.equal((await runner.read(run.id)).retryCount, undefined);
  }

  mode = 'hang';
  const beforeTimeout = seen.length;
  const [timed] = await runner.submit({ kind: 'candy', models: [{ id: 'fixture/one' }], timeoutMs: 80 });
  await waitFor(() => runner.get(timed.id)?.status === 'error' && !runner.busy(timed.id));
  assert.equal(seen.length - beforeTimeout, 1, 'timeout must not retry');
  assert.equal((await runner.read(timed.id)).retryCount, undefined);

  const beforeCancel = seen.length;
  const [cancelled] = await runner.submit({ kind: 'candy', models: [{ id: 'fixture/one' }], timeoutMs: 0 });
  await waitFor(() => seen.length > beforeCancel);
  await runner.cancel(cancelled.id);
  await waitFor(() => runner.get(cancelled.id)?.status === 'cancelled' && !runner.busy(cancelled.id));
  assert.equal(seen.length - beforeCancel, 1, 'cancel must not retry');
  assert.equal((await runner.read(cancelled.id)).retryCount, undefined);
});

test('fingerprint retries only the transiently failed sample once and scores all 3 samples', async t => {
  let calls = 0;
  const { runner, seen } = await enhancementSetup(t, {
    settings: { transientRetry: true },
    runnerOptions: { bank: fakeFingerprintBank(), retryBackoffMs: 15 },
    handler({ res }) {
      calls++;
      if (calls === 1) {
        res.writeHead(503);
        res.end('{"error":{"message":"transient fp"}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-magpie-provider': 'fixture', 'x-magpie-model': 'fixture/one' });
      res.end('data: ' + JSON.stringify({ model: 'fixture/one', id: 'fp-' + calls, choices: [{ index: 0, delta: { content: FINGERPRINT_NUMBERS }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 50, total_tokens: 60 } }) + '\n\ndata: [DONE]\n\n');
    },
  });

  const [run] = await runner.submit({ kind: 'fingerprint', concurrency: 3, models: [{ id: 'fixture/one' }] });
  await waitFor(() => runner.get(run.id)?.status === 'completed' && !runner.busy(run.id));
  const saved = await runner.read(run.id);
  assert.equal(seen.length, 4);
  assert.equal(saved.retryCount, 1);
  assert.equal(saved.samples.filter(s => s.retryCount === 1).length, 1);
  assert.equal(saved.samples.filter(s => ['complete', 'truncated'].includes(s.state)).length, 3);
  assert.equal(saved.analysis.decision, 'scored');
});

test('fingerprint retries SSE Upstream HTTP/2 stream failed once and fails explicitly as connection when retries are disabled', async t => {
  let calls = 0;
  const { runner, seen } = await enhancementSetup(t, {
    settings: { transientRetry: true },
    runnerOptions: { bank: fakeFingerprintBank(), retryBackoffMs: 15 },
    handler({ res }) {
      calls++;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-magpie-provider': 'fixture', 'x-magpie-model': 'fixture/one' });
      if (calls === 1) {
        res.write('data: ' + JSON.stringify({ model: 'fixture/one', id: 'fp-cut', choices: [{ index: 0, delta: { content: FINGERPRINT_NUMBERS + ', ' } }] }) + '\n\n');
        res.end('event: error\ndata: ' + JSON.stringify({ error: { message: 'Upstream HTTP/2 stream failed' } }) + '\n\n');
        return;
      }
      res.end('data: ' + JSON.stringify({ model: 'fixture/one', id: 'fp-' + calls, choices: [{ index: 0, delta: { content: FINGERPRINT_NUMBERS }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 50, total_tokens: 60 } }) + '\n\ndata: [DONE]\n\n');
    },
  });

  const [run] = await runner.submit({ kind: 'fingerprint', concurrency: 3, models: [{ id: 'fixture/one' }] });
  await waitFor(() => runner.get(run.id)?.status === 'completed' && !runner.busy(run.id));
  const saved = await runner.read(run.id);
  assert.equal(seen.length, 4);
  assert.equal(saved.retryCount, 1);
  assert.equal(saved.samples.filter(s => s.retryCount === 1).length, 1);
  assert.equal(saved.analysis.decision, 'scored');

  const disabled = await enhancementSetup(t, {
    settings: { transientRetry: false },
    runnerOptions: { bank: fakeFingerprintBank(), retryBackoffMs: 15 },
    handler({ res }) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-magpie-provider': 'fixture', 'x-magpie-model': 'fixture/one' });
      res.write('data: ' + JSON.stringify({ model: 'fixture/one', id: 'fp-cut', choices: [{ index: 0, delta: { content: FINGERPRINT_NUMBERS + ', ' } }] }) + '\n\n');
      res.end('event: error\ndata: ' + JSON.stringify({ error: { message: 'Upstream HTTP/2 stream failed' } }) + '\n\n');
    },
  });
  const [failedRun] = await disabled.runner.submit({ kind: 'fingerprint', concurrency: 3, models: [{ id: 'fixture/one' }] });
  await waitFor(() => disabled.runner.get(failedRun.id)?.status === 'error' && !disabled.runner.busy(failedRun.id));
  const savedFailed = await disabled.runner.read(failedRun.id);
  assert.equal(disabled.seen.length, 3);
  assert.ok(savedFailed.samples.every(s => s.state === 'failed'));
  assert.equal(failureInfo(savedFailed)?.code, 'connection');
});

test('cancelling a run waiting in retry_backoff cancels cleanly without firing Attempt 2', async t => {
  let calls = 0;
  const { runner } = await enhancementSetup(t, {
    settings: { transientRetry: true },
    runnerOptions: { retryBackoffMs: 60000 },
    handler({ res }) {
      calls++;
      res.writeHead(503);
      res.end('{"error":{"message":"temporary"}}');
    },
  });

  const [run] = await runner.submit({ kind: 'candy', models: [{ id: 'fixture/one' }] });
  await waitFor(() => runner.queueStatus().queued.some(item => item.runId === run.id && item.reason === 'retry_backoff'));
  assert.equal(calls, 1);

  await runner.cancel(run.id);
  await waitFor(() => runner.get(run.id)?.status === 'cancelled' && !runner.busy(run.id));
  assert.equal(calls, 1);
  assert.equal(runner.queueStatus().queued.length, 0);
});

test('Settings & ConfigTransfer persist transientRetry without altering queuePolicyHash', async t => {
  const defaultHash = queuePolicyHash(DEFAULT_QUEUE);
  const dir = await temporary(t);
  const settings = new Settings(dir, { capabilities: { presets: true, retention: true, progressNotice: true, queue: true, usage: true } });
  await settings.init();
  t.after(() => settings.close());

  assert.equal(Object.hasOwn(settings.bootstrap(), 'transientRetry'), false);
  const savedOn = await settings.save({ expectedRevision: settings.snapshot().revision, patch: { transientRetry: true } });
  assert.equal(savedOn.changed.transientRetry, true);
  assert.equal(settings.bootstrap().transientRetry, true);
  assert.equal(queuePolicyHash(settings.snapshot().queue || DEFAULT_QUEUE), defaultHash);

  const reloaded = new Settings(dir, { capabilities: { presets: true, retention: true, progressNotice: true, queue: true, usage: true } });
  await reloaded.init();
  t.after(() => reloaded.close());
  assert.equal(reloaded.bootstrap().transientRetry, true);

  await reloaded.save({ expectedRevision: reloaded.snapshot().revision, patch: { transientRetry: false } });
  assert.equal(Object.hasOwn(reloaded.bootstrap(), 'transientRetry'), false);

  const env = await enhancementSetup(t, { settings: { transientRetry: true } });
  const transfer = new ConfigTransfer({ settings: env.settings, favorites: env.favorites, runner: env.runner });
  const exported = transfer.export({ shareMode: true });
  assert.equal(exported.payload.settings.transientRetry, true);

  await env.settings.save({ expectedRevision: env.settings.snapshot().revision, patch: { transientRetry: false } });
  assert.equal(env.settings.snapshot().transientRetry, undefined);
  const preview = await transfer.preview({ document: exported, choices: { settings: { transientRetry: 'overwrite' } } });
  assert.ok(preview.token);
  await transfer.apply({ token: preview.token, confirm: true });
  assert.equal(env.settings.snapshot().transientRetry, true);
});

test('UI syncs #transient-retry with local settings, resets partial stream on retry, and accepts transientRetry/theme/fingerprint in config import UI', async t => {
  const runId = '11111111-1111-4111-8111-111111111111';
  const batchId = '22222222-2222-4222-8222-222222222222';
  const createdAt = new Date().toISOString();
  let state = { revision: 1, manual: { pelican: { maxTokens: 64000, timeoutMs: 600000, concurrency: 2, prompt: 'test', api: 'auto' }, candy: { maxTokens: 64000, timeoutMs: 600000, concurrency: 3, api: 'auto' }, fingerprint: { maxTokens: 64000, timeoutMs: 600000, concurrency: 3, api: 'auto', strict: false, serviceTier: 'default' } }, retention: { days: 7 }, progressNotice: { enabled: true }, presets: [] };
  const patches = [];
  const ui = await uiHarness({
    bootstrap: {
      models: [{ id: 'fixture/one', name: 'One', provider: 'fixture', providerName: 'Fixture', efforts: [], nativeEndpoints: [] }],
      runs: [{ id: runId, batchId, kind: 'pelican', model: 'fixture/one', modelName: 'One', provider: 'fixture', providerName: 'Fixture', status: 'running', createdAt, startedAt: createdAt, progress: { schema: 1, revision: 1, phase: 'waiting_response', firstEventAt: null, firstReasoningAt: null, firstOutputAt: null, lastDataAt: null } }],
      defaultPrompt: 'test',
      queueAvailable: true,
      configAvailable: true,
      settingsCapabilities: { memory: true, presets: true, retention: true, progressNotice: true, queue: true, usage: true },
      settings: { ...state, presetCatalog: [] },
    },
    settings: async (path, options) => {
      if (path === 'api/settings') return { settings: structuredClone(state), recoveryError: '' };
      const body = JSON.parse(options.body);
      patches.push(body.patch);
      state.revision++;
      if (Object.hasOwn(body.patch, 'transientRetry')) {
        if (body.patch.transientRetry) state.transientRetry = true;
        else delete state.transientRetry;
      }
      return { revision: state.revision, changed: body.patch, recoveryError: '' };
    },
    detail: () => ({
      id: runId, batchId, kind: 'pelican', model: 'fixture/one', modelName: 'One', provider: 'fixture', providerName: 'Fixture',
      status: 'completed', retryCount: 1, createdAt, startedAt: createdAt, finishedAt: createdAt, elapsedMs: 1200,
      hasHTML: true, html: '<!doctype html><html><body>ok</body></html>', content: '<!doctype html><html><body>ok</body></html>', reasoning: '',
      usage: { prompt_tokens: 10, completion_tokens: 40, total_tokens: 50 },
      tokens: { output: 40, total: 50 },
      progress: { schema: 1, revision: 4, phase: 'ended', firstEventAt: createdAt, firstReasoningAt: null, firstOutputAt: createdAt, lastDataAt: createdAt },
    }),
    request: undefined,
  });
  t.after(() => ui.closeStream());
  await waitFor(() => !ui.elements.get('generate').disabled);

  const sidebarToggle = ui.elements.get('transient-retry');
  assert.equal(ui.elements.get('transient-retry-row').hidden, false);
  assert.equal(sidebarToggle.checked, false);

  sidebarToggle.checked = true;
  await sidebarToggle.fire('change');
  await waitFor(() => patches.length === 1);
  assert.deepEqual(patches[0], { transientRetry: true });
  assert.equal(sidebarToggle.checked, true);

  // Verify live stream reset on running -> queued retry transition (including usageRevision)
  ui.event('delta', { id: runId, content: 'STALE_CHUNK', contentChars: 11, usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 }, tokens: { output: 7, total: 12 }, usageRevision: 3 });
  ui.event('run', { run: { id: runId, batchId, kind: 'pelican', model: 'fixture/one', modelName: 'One', provider: 'fixture', providerName: 'Fixture', status: 'queued', retryCount: 1, createdAt, startedAt: null, contentChars: 0, reasoningChars: 0, progress: { schema: 1, revision: 2, phase: 'queued', firstEventAt: null, firstReasoningAt: null, firstOutputAt: null, lastDataAt: null } } });
  await waitFor(() => {
    ui.flushFrames();
    const cards = ui.descendants(ui.elements.get('results'), 'article');
    return cards.some(card => card.dataset.runId === runId && card.dataset.state === 'queued');
  });
  const card = ui.descendants(ui.elements.get('results'), 'article').find(el => el.dataset.runId === runId);
  assert.ok(ui.descendants(card, 'p').some(p => p.textContent.includes('瞬时异常退避重试中')));

  // Attempt 2 completes and detail drawer retains Attempt 2 usage/tokens instead of wiping via stale usageRevision
  ui.event('run', { run: { id: runId, batchId, kind: 'pelican', model: 'fixture/one', modelName: 'One', provider: 'fixture', providerName: 'Fixture', status: 'completed', retryCount: 1, hasHTML: true, createdAt, startedAt: createdAt, finishedAt: createdAt, elapsedMs: 1200, progress: { schema: 1, revision: 4, phase: 'ended', firstEventAt: createdAt, firstReasoningAt: null, firstOutputAt: createdAt, lastDataAt: createdAt } } });
  await waitFor(() => { ui.flushFrames(); return card.dataset.state === 'completed'; });
  const detailBtn = ui.descendants(card, 'button').find(btn => btn.textContent === '查看详情');
  assert.ok(detailBtn);
  await detailBtn.fire('click');
  await waitFor(() => ui.descendants(ui.elements.get('drawer-content')).some(el => el.className === 'usage-value' && el.textContent === '40'));
  await ui.elements.get('drawer-close').fire('click');

  // Verify lab-tools config import draft accepts transientRetry, theme, and fingerprint plans + local checkbox toggle
  let transientFlag = true;
  const savedLocal = [];
  const body = ui.elements.get('drawer-content'), footer = ui.elements.get('drawer-footer');
  body.replaceChildren(); footer.replaceChildren();
  const tools = createLabTools({
    document: ui.document,
    $: id => ui.elements.get(id),
    api: async path => path === 'api/queue/status' ? { queued: [], cooldowns: [], recoveryError: '' } : { accounts: [] },
    settingsUI: {
      snapshot: () => ({ capabilities: { usage: false }, queue: null, transientRetry: transientFlag }),
      flush: async () => ({ state: 'saved' }),
      refresh: async () => {},
      savePatch: async patch => { savedLocal.push(patch); if (Object.hasOwn(patch, 'transientRetry')) transientFlag = patch.transientRetry; return { state: 'saved' }; },
    },
    openDrawer: () => { body.replaceChildren(); footer.replaceChildren(); return body; },
    closeDrawer: () => {},
    confirmAction: async () => true,
    models: () => [{ provider: 'fixture', id: 'fixture/one' }],
    records: () => [],
    filteredIds: () => [],
    readFilters: () => ({}),
    setFilters: () => {},
    onUpdated: async () => {},
  });
  tools.load({ queueAvailable: true, configAvailable: true });
  tools.appendLocal(body);

  const localToggle = ui.descendants(body, 'input').find(el => el.getAttribute('aria-label') === '429 / 瞬时网络异常自动退避重试 1 次');
  assert.ok(localToggle);
  assert.equal(localToggle.checked, true);
  localToggle.checked = false;
  await localToggle.fire('change');
  assert.deepEqual(savedLocal, [{ transientRetry: false }]);

  const importBtn = ui.descendants(body, 'button').find(btn => btn.textContent === '从本地 JSON 导入');
  await importBtn.fire('click');
  const file = ui.descendants(body, 'input').find(el => el.type === 'file');
  const doc = {
    schema: 'model-lab-config-v1',
    payload: {
      settings: { theme: 'dark', transientRetry: true },
      favorites: [{ sourceRef: 'target-1', modelId: 'fixture/one', account: { mode: 'auto' } }],
      plans: [{ sourceRef: 'plan-1', favoriteRef: 'target-1', kind: 'fingerprint' }],
    },
  };
  file.files = [{ size: 400, text: async () => JSON.stringify(doc) }];
  await file.fire('change');
  const previewBtn = ui.descendants(body, 'button').find(btn => btn.textContent === '预览配置差异');
  assert.equal(previewBtn.disabled, false, 'Config import draft must accept theme, transientRetry, and fingerprint plans');
});
