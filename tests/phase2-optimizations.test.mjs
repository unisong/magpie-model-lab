import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { RunStore } from '../lib/store.mjs';
import { Runner } from '../lib/runner.mjs';
import { Gateway } from '../lib/gateway.mjs';
import { Settings } from '../lib/settings.mjs';
import { ConfigTransfer } from '../lib/config-transfer.mjs';
import { Favorites } from '../lib/favorites.mjs';
import { createBatchCompare } from '../ui/batch-compare.mjs';
import { createBatchRetest } from '../ui/batch-retest.mjs';
import { summary } from '../lib/result.mjs';
import { temporary, waitFor } from './helpers.mjs';
import { uiHarness } from './ui-harness.mjs';

function fakeBank() {
  return {
    async load() {
      return {
        meta: { builtAt: '2026-12-18T00:00:00Z', sha256: 'b'.repeat(64), modelCount: 1, sdkVersion: '0.2.0' },
        detector: { analyze: () => ({ decision: 'scored', probability: 0.9, results: [{ model: 'ref/a', display_name: 'Ref A', probability: 0.9, score: 1 }] }) },
      };
    },
    async close() {},
  };
}

async function multiProviderSetup(t, models, handler) {
  const seen = { requests: [], active: 0, peak: 0, activeByProvider: new Map(), peakByProvider: new Map() };
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ object: 'list', data: models.map(id => ({ id, name: id, reasoning_levels: ['low'], modalities: { output: ['text'] } })) }));
      return;
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    const provider = payload.model.split('/')[0];
    seen.requests.push({ model: payload.model, provider, headers: req.headers });
    seen.active++; seen.peak = Math.max(seen.peak, seen.active);
    const nextP = (seen.activeByProvider.get(provider) || 0) + 1;
    seen.activeByProvider.set(provider, nextP);
    seen.peakByProvider.set(provider, Math.max(seen.peakByProvider.get(provider) || 0, nextP));
    res.on('close', () => {
      seen.active--;
      seen.activeByProvider.set(provider, (seen.activeByProvider.get(provider) || 1) - 1);
    });
    if (handler) await handler({ req, res, payload, provider });
    else { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const dir = await temporary(t);
  const store = new RunStore(dir); await store.init();
  const settings = new Settings(dir, { capabilities: { presets: true, retention: true, progressNotice: true, queue: true, usage: true } }); await settings.init();
  const gateway = new Gateway({ url: `http://127.0.0.1:${server.address().port}` });
  const runner = new Runner({ store, gateway, bank: fakeBank(), settings });
  const favorites = new Favorites({ dir, runner }); await favorites.init();
  t.after(async () => { await runner.close(); await favorites.close(); await settings.close(); });
  return { dir, store, settings, runner, favorites, seen };
}

test('concurrency limits each provider independently so multiple providers start simultaneously', async t => {
  const { runner, seen } = await multiProviderSetup(t, ['alpha/m1', 'alpha/m2', 'beta/m1', 'gamma/m1']);
  const created = await runner.submit({
    kind: 'pelican',
    concurrency: 1,
    prompt: 'test parallel',
    models: [{ id: 'alpha/m1' }, { id: 'alpha/m2' }, { id: 'beta/m1' }, { id: 'gamma/m1' }],
    timeoutMs: 0,
  });
  await waitFor(() => seen.requests.length === 3);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(seen.requests.length, 3, 'alpha/m2 must wait while alpha/m1 is active');
  assert.deepEqual([...new Set(seen.requests.map(r => r.provider))].sort(), ['alpha', 'beta', 'gamma']);
  assert.equal(seen.peakByProvider.get('alpha'), 1);
  assert.equal(seen.peakByProvider.get('beta'), 1);
  assert.equal(seen.peakByProvider.get('gamma'), 1);
  await runner.cancelBatch(created[0].batchId);
});

test('fingerprint queues samples in round-robin order across models within a batch', async t => {
  const { runner, seen } = await multiProviderSetup(t, ['same/a', 'same/b', 'same/c']);
  const created = await runner.submit({
    kind: 'fingerprint',
    concurrency: 3,
    models: [{ id: 'same/a' }, { id: 'same/b' }, { id: 'same/c' }],
    timeoutMs: 0,
  });
  await waitFor(() => seen.requests.length === 3);
  assert.deepEqual(seen.requests.map(r => r.model).sort(), ['same/a', 'same/b', 'same/c']);
  await runner.cancelBatch(created[0].batchId);
});

test('per-provider clientIdentity overrides persist in Settings/ConfigTransfer and apply per target in Runner', async t => {
  const { settings, favorites, runner } = await multiProviderSetup(t, ['alpha/m1', 'beta/m1', 'gamma/m1']);
  assert.equal(Object.hasOwn(settings.bootstrap(), 'clientIdentityByProvider'), false);
  await settings.save({
    expectedRevision: settings.snapshot().revision,
    patch: { clientIdentityByProvider: { alpha: 'codex', beta: 'default', ignored: '' } },
  });
  assert.deepEqual(settings.bootstrap().clientIdentityByProvider, { alpha: 'codex', beta: 'default' });

  const transfer = new ConfigTransfer({ settings, favorites, runner });
  const exported = transfer.export({ shareMode: true });
  assert.deepEqual(exported.payload.settings.clientIdentityByProvider, { alpha: 'codex', beta: 'default' });
  await settings.save({ expectedRevision: settings.snapshot().revision, patch: { clientIdentityByProvider: {} } });
  assert.equal(Object.hasOwn(settings.bootstrap(), 'clientIdentityByProvider'), false);
  const preview = await transfer.preview({ document: exported, choices: { settings: { clientIdentityByProvider: 'overwrite' } } });
  await transfer.apply({ token: preview.token, confirm: true });
  assert.deepEqual(settings.bootstrap().clientIdentityByProvider, { alpha: 'codex', beta: 'default' });

  const created = await runner.submit({
    kind: 'candy',
    clientIdentity: 'claude-code',
    targets: [
      { modelId: 'alpha/m1', account: { mode: 'auto' }, clientIdentity: 'codex' },
      { modelId: 'beta/m1', account: { mode: 'auto' }, clientIdentity: 'default' },
      { modelId: 'gamma/m1', account: { mode: 'auto' } },
    ],
    timeoutMs: 0,
  });
  const byModel = new Map(created.map(r => [r.model, r.clientIdentity]));
  assert.equal(byModel.get('alpha/m1'), 'codex');
  assert.equal(byModel.get('beta/m1'), undefined, 'explicit default overrides global claude-code');
  assert.equal(byModel.get('gamma/m1'), 'claude-code');
  await runner.cancelBatch(created[0].batchId);
});

test('batch-compare opens in reading drawer from trigger button, highlights majority drift, sorts rows, and invokes onSelect', async t => {
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: 'test' } });
  t.after(() => ui.closeStream());
  await waitFor(() => !ui.elements.get('generate').disabled);

  let picked = '', drawerOpen = false, drawerTitle = '', drawerMode = '', disposeFn = null;
  const drawerContent = ui.elements.get('drawer-content');
  const drawerFooter = ui.elements.get('drawer-footer');
  const compare = createBatchCompare(ui.document, {
    resultNames: run => [run.modelName, run.providerName],
    openDrawer: (title, _origin, mode, dispose) => {
      drawerOpen = true; drawerTitle = title; drawerMode = mode; disposeFn = dispose;
      drawerContent.replaceChildren(); drawerFooter.replaceChildren();
      return drawerContent;
    },
    closeDrawer: () => {
      if (!drawerOpen) return;
      drawerOpen = false;
      const fn = disposeFn; disposeFn = null;
      fn?.();
      drawerContent.replaceChildren(); drawerFooter.replaceChildren();
    },
    footerHost: () => drawerFooter,
    onSelect: id => { picked = id; },
  });
  const base = { batchId: 'b', kind: 'fingerprint', createdAt: '2026-12-18T00:00:00Z', status: 'completed' };
  const r1 = { ...base, id: 'r1', modelName: 'M', providerName: 'SiteA', firstContentMs: 500, elapsedMs: 3000, fingerprint: { prediction: 'Model X', probability: 0.95, decision: 'scored' } };
  const r2 = { ...base, id: 'r2', modelName: 'M', providerName: 'SiteB', firstContentMs: 200, elapsedMs: 1200, fingerprint: { prediction: 'Model X', probability: 0.88, decision: 'scored' } };
  const r3 = { ...base, id: 'r3', modelName: 'M', providerName: 'SiteC', firstContentMs: 900, elapsedMs: 5000, fingerprint: { prediction: 'Fake Y', probability: 0.72, decision: 'scored' } };
  const r4 = { ...base, id: 'r4', modelName: 'M', providerName: 'SiteD', status: 'error', error: 'HTTP 503', upstreamStatus: 503 };

  compare.update([r1]);
  assert.equal(compare.button.hidden, true, 'hidden for single run');

  compare.update([r1, r2, r3, r4]);
  assert.equal(compare.button.hidden, false);
  assert.equal(compare.button.textContent, '横向对比 · 1 偏离');
  assert.equal(compare.button.dataset.tone, 'warning');
  assert.equal(ui.descendants(compare.root, 'tr').length, 1, 'no table body rows allocated while drawer is closed');

  await compare.button.fire('click');
  assert.equal(drawerOpen, true);
  assert.equal(drawerTitle, '横向对比');
  assert.equal(drawerMode, 'reading');
  const title = ui.descendants(compare.root).find(el => el.className === 'batch-compare-title').textContent;
  assert.match(title, /4 份/);
  assert.match(title, /1 异常/);
  assert.match(title, /1 偏离多数\(Model X\)/);

  const sort = ui.descendants(compare.root, 'select')[0];
  sort.value = 'elapsed'; await sort.fire('change');
  let rowIds = ui.descendants(compare.root, 'tr').slice(1).map(tr => tr.dataset.runId);
  assert.deepEqual(rowIds, ['r2', 'r1', 'r3', 'r4']);

  sort.value = 'status'; await sort.fire('change');
  rowIds = ui.descendants(compare.root, 'tr').slice(1).map(tr => tr.dataset.runId);
  assert.equal(rowIds[0], 'r4');
  assert.equal(rowIds[1], 'r3');

  const driftRow = ui.descendants(compare.root, 'tr').find(tr => tr.dataset.runId === 'r3');
  assert.equal(driftRow.dataset.tone, 'warning');
  await driftRow.fire('click');
  assert.equal(drawerOpen, false, 'clicking a row closes the comparison drawer');
  assert.equal(picked, 'r3');
});

test('batch-retest abnormal button lists error and cancelled runs and hides when none remain', async t => {
  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: 'test' } });
  t.after(() => ui.closeStream());
  await waitFor(() => !ui.elements.get('generate').disabled);

  let triggered = [];
  const retest = createBatchRetest(ui.document, {
    onRetest: () => {},
    onRetestAbnormal: ids => { triggered = ids; },
    onSource: () => {},
  });
  const ok = summary({ id: '1', batchId: 'b', kind: 'candy', status: 'completed', createdAt: '2026-12-18T00:00:00Z', candy: { verdict: 'match', answer: 21, expected: 21 } });
  const err = summary({ id: '2', batchId: 'b', kind: 'candy', status: 'error', error: 'timeout', createdAt: '2026-12-18T00:00:00Z' });
  const can = summary({ id: '3', batchId: 'b', kind: 'candy', status: 'cancelled', createdAt: '2026-12-18T00:00:00Z' });

  retest.update([ok], { canRetest: true });
  assert.equal(retest.abnormalButton.hidden, true);

  retest.update([ok, err, can], { canRetest: true });
  assert.equal(retest.abnormalButton.hidden, false);
  assert.equal(retest.abnormalButton.disabled, false);
  assert.equal(retest.abnormalButton.textContent, '复测异常 (2)');
  await retest.abnormalButton.fire('click');
  assert.deepEqual(triggered, ['2', '3']);
});

test('UI supports select-visible toggle, per-provider identity submit, and quick-cancel on running batch pill', async t => {
  const now = new Date().toISOString();
  const batchId = '11111111-1111-4111-8111-111111111111';
  let submitted = null, cancelledBatch = null, streamCtrl;
  const patches = [], savedFavorites = [];
  let rev = 1;
  const models = [
    { id: 'site-a/gpt-6.3', name: 'GPT-6.3 Astra', provider: 'site-a', providerName: 'Site A', efforts: [] },
    { id: 'site-b/gpt-6.3', name: 'GPT-6.3 Astra', provider: 'site-b', providerName: 'Site B', efforts: [] },
    { id: 'site-a/other', name: 'Other', provider: 'site-a', providerName: 'Site A', efforts: [] },
  ];
  const ui = await uiHarness({
    request: async (path, options = {}) => {
      if (path === 'api/bootstrap') return Response.json({
        models,
        runs: [{ id: '22222222-2222-4222-8222-222222222222', batchId, kind: 'candy', model: 'site-a/gpt-6.3', modelName: 'GPT-6.3 Astra', provider: 'site-a', providerName: 'Site A', status: 'running', createdAt: now, startedAt: now }],
        defaultPrompt: 'test',
        batchCancel: true,
        accountsAvailable: true,
        favoritesAvailable: true,
        settingsCapabilities: { memory: true, presets: true, retention: true, progressNotice: true, queue: true, usage: true },
        settings: { revision: rev, manual: { pelican: { maxTokens: 64000, timeoutMs: 600000, concurrency: 2, prompt: 'test', api: 'auto' }, candy: { maxTokens: 64000, timeoutMs: 600000, concurrency: 3, api: 'auto' }, fingerprint: { maxTokens: 64000, timeoutMs: 600000, concurrency: 3, api: 'auto', strict: false, serviceTier: 'default' } }, retention: { days: 7 }, progressNotice: { enabled: true }, presets: [], presetCatalog: [] },
      });
      if (path === 'api/events') return new Response(new ReadableStream({ start(c) { streamCtrl = c; } }));
      if (path === 'api/settings/save') {
        const body = JSON.parse(options.body);
        patches.push(body.patch);
        rev++;
        return Response.json({ revision: rev, changed: body.patch, recoveryError: '' });
      }
      if (path === 'api/runs' && options.method === 'POST') {
        submitted = JSON.parse(options.body);
        return Response.json({ runs: [{ id: '33333333-3333-4333-8333-333333333333', batchId: '44444444-4444-4444-8444-444444444444', kind: 'pelican', model: 'site-a/gpt-6.3', status: 'queued', createdAt: now }] });
      }
      if (path === `api/batches/${batchId}/cancel` && options.method === 'POST') {
        cancelledBatch = batchId;
        return Response.json({ runs: [{ id: '22222222-2222-4222-8222-222222222222', batchId, kind: 'candy', model: 'site-a/gpt-6.3', status: 'cancelled', createdAt: now }] });
      }
      if (path === 'api/favorites') return Response.json({ enabled: true, concurrency: 3, favorites: [], plans: [] });
      if (path === 'api/favorites/save' && options.method === 'POST') {
        savedFavorites.push(JSON.parse(options.body));
        return Response.json({ ok: true });
      }
      return Response.json({});
    },
  });
  await waitFor(() => !ui.elements.get('generate').disabled && streamCtrl);
  t.after(() => streamCtrl.close());

  // Quick cancel pill on running batch
  const pillCancel = ui.descendants(ui.elements.get('running-batch-list')).find(el => el.className === 'running-batch-cancel');
  assert.ok(pillCancel);
  await pillCancel.fire('click');
  assert.equal(cancelledBatch, batchId);
  assert.equal(ui.elements.get('running-batches').hidden, true);

  // Select-visible toggle
  const search = ui.elements.get('model-search');
  search.value = 'astra';
  await search.fire('input');
  const selectAllBtn = ui.elements.get('select-visible-models');
  assert.equal(selectAllBtn.hidden, false);
  assert.equal(selectAllBtn.textContent, '全选当前 (2)');
  await selectAllBtn.fire('click');
  assert.equal(ui.elements.get('selection-count').textContent, '已选 2');
  assert.equal(selectAllBtn.textContent, '取消当前 (2)');

  // Per-provider client identity override on site-a
  const idSelectA = ui.descendants(ui.elements.get('selected-models'), 'select').find(el => el.className === 'selected-identity-select' && el.dataset.provider === 'site-a');
  assert.ok(idSelectA);
  idSelectA.value = 'codex';
  await idSelectA.fire('change');
  await waitFor(() => patches.some(p => p.clientIdentityByProvider?.['site-a'] === 'codex'));

  await ui.elements.get('generate').fire('click');
  await waitFor(() => submitted);
  const tA = submitted.targets.find(t => t.modelId === 'site-a/gpt-6.3');
  const tB = submitted.targets.find(t => t.modelId === 'site-b/gpt-6.3');
  assert.equal(tA.clientIdentity, 'codex');
  assert.equal(tB.clientIdentity, undefined);
  assert.equal(ui.descendants(ui.elements.get('current-panel')).some(el => el.className === 'batch-compare'), false, 'batch-compare must not sit inline inside current-panel');

  // Favorite-selected honors per-provider clientIdentity override
  await ui.elements.get('favorite-selected').fire('click');
  await waitFor(() => savedFavorites.length === 2);
  const favA = savedFavorites.find(item => item.modelId === 'site-a/gpt-6.3');
  const favB = savedFavorites.find(item => item.modelId === 'site-b/gpt-6.3');
  assert.deepEqual(favA.clientIdentities, { pelican: 'codex' });
  assert.equal(favB.clientIdentities, undefined);
});

test('fingerprint recent history batches expose batch-compare drawer trigger and abnormal retest alongside original retest', async t => {
  const models = [
    { id: 'site-a/gpt-6.3', name: 'GPT-6.3', provider: 'site-a', providerName: '站点A', efforts: [] },
    { id: 'site-b/gpt-6.3', name: 'GPT-6.3', provider: 'site-b', providerName: '站点B', efforts: [] },
    { id: 'site-c/gpt-6.3', name: 'GPT-6.3', provider: 'site-c', providerName: '站点C', efforts: [] },
  ];
  const runs = [
    { id: 'curr-1', batchId: 'b-curr', kind: 'fingerprint', model: 'site-a/gpt-6.3', modelName: 'GPT-6.3', provider: 'site-a', providerName: '站点A', status: 'completed', createdAt: '2026-12-21T07:40:00Z', elapsedMs: 9000, fingerprint: { decision: 'scored', prediction: 'gpt-6.3-astra', probability: 0.99, completed: 3, valid: 3 } },
    { id: 'old-1', batchId: 'b-old', kind: 'fingerprint', model: 'site-a/gpt-6.3', modelName: 'GPT-6.3', provider: 'site-a', providerName: '站点A', status: 'completed', createdAt: '2026-12-21T07:28:00Z', elapsedMs: 12000, fingerprint: { decision: 'scored', prediction: 'gpt-6.3-astra', probability: 0.98, completed: 3, valid: 3 } },
    { id: 'old-2', batchId: 'b-old', kind: 'fingerprint', model: 'site-b/gpt-6.3', modelName: 'GPT-6.3', provider: 'site-b', providerName: '站点B', status: 'completed', createdAt: '2026-12-21T07:28:01Z', elapsedMs: 11000, fingerprint: { decision: 'scored', prediction: 'gpt-6.3-astra', probability: 0.97, completed: 3, valid: 3 } },
    { id: 'old-3', batchId: 'b-old', kind: 'fingerprint', model: 'site-c/gpt-6.3', modelName: 'GPT-6.3', provider: 'site-c', providerName: '站点C', status: 'error', error: 'HTTP 429 rate limit', createdAt: '2026-12-21T07:28:02Z', elapsedMs: 3000, fingerprint: { completed: 0, valid: 0 } },
  ];
  const ui = await uiHarness({
    search: '?view=fingerprint',
    bootstrap: { version: '1.3.1', models, runs, defaultPrompt: 'p', fingerprintAvailable: true, retestAvailable: true, historyTimeZone: 'UTC' },
    detail: id => runs.find(r => r.id === id),
  });
  t.after(() => ui.closeStream());
  const recent = ui.elements.get('fingerprint-recent');
  const heading = await waitFor(() => ui.descendants(recent).find(el => el.className === 'recent-batch-heading'));
  const abnormalBtn = ui.descendants(heading, 'button').find(b => b.className.includes('batch-retest-abnormal'));
  const compareBtn = ui.descendants(heading, 'button').find(b => b.className.includes('batch-compare-trigger'));
  const retestBtn = ui.descendants(heading, 'button').find(b => b.textContent === '原条件复测');
  assert.ok(abnormalBtn && !abnormalBtn.hidden, 'recent batch with error must show abnormal retest button');
  assert.equal(abnormalBtn.textContent, '复测异常 (1)');
  assert.ok(compareBtn && !compareBtn.hidden, 'recent batch with >=2 runs must show batch-compare button');
  assert.equal(compareBtn.textContent, '横向对比');
  assert.equal(retestBtn.parentElement, heading);

  await compareBtn.fire('click');
  assert.equal(ui.elements.get('favorite-drawer').hidden, false);
  assert.equal(ui.elements.get('drawer-title').textContent, '横向对比');
  const rows = ui.descendants(ui.elements.get('drawer-content'), 'tr').filter(tr => tr.className === 'batch-compare-row');
  assert.equal(rows.length, 3);
  const targetRow = rows.find(tr => tr.dataset.runId === 'old-2');
  assert.ok(targetRow);
  await targetRow.fire('click');
  assert.equal(ui.elements.get('favorite-drawer').hidden, true);
  const card = ui.descendants(recent, 'article').find(el => el.dataset.runId === 'old-2');
  assert.equal(card?.dataset.sourceFocus, 'true');
});

test('automatic fingerprint daily batch in history renders fingerprint patrol preview instead of candy hit rate', async t => {
  const runs = [
    { id: 'auto-fp-1', batchId: 'b-afp-1', kind: 'fingerprint', source: 'automatic', favoriteId: 'fav-1', scheduledAt: '2026-12-21T09:00:00Z', createdAt: '2026-12-21T09:00:05Z', model: 'site-a/gpt-6.3', modelName: 'GPT-6.3', provider: 'site-a', providerName: '站点A', status: 'completed', fingerprint: { decision: 'scored', prediction: 'gpt-6.3-astra', probability: 0.99, completed: 3, valid: 3 } },
    { id: 'auto-fp-2', batchId: 'b-afp-2', kind: 'fingerprint', source: 'automatic', favoriteId: 'fav-1', scheduledAt: '2026-12-21T10:00:00Z', createdAt: '2026-12-21T10:00:05Z', model: 'site-a/gpt-6.3', modelName: 'GPT-6.3', provider: 'site-a', providerName: '站点A', status: 'completed', fingerprint: { decision: 'scored', prediction: 'gpt-6.3-astra', probability: 0.96, completed: 3, valid: 3 } },
  ];
  const ui = await uiHarness({
    search: '?view=history',
    bootstrap: { version: '1.3.1', models: [], runs, defaultPrompt: 'p', fingerprintAvailable: true, historyTimeZone: 'UTC' },
    detail: id => runs.find(r => r.id === id),
  });
  t.after(() => ui.closeStream());
  const row = await waitFor(() => ui.descendants(ui.elements.get('history-list'), 'button').find(btn => btn.className === 'history-row'));
  await row.fire('click');
  assert.equal(ui.elements.get('history-preview-title').textContent, '指纹每日预览');
  const results = ui.elements.get('history-results');
  assert.equal(results.dataset.layout, 'daily-fingerprint');
  const texts = ui.descendants(results).map(el => el.textContent);
  assert.ok(texts.includes('最常匹配候选'), 'daily fingerprint preview must use fingerprint metric caption');
  assert.ok(!texts.includes('答案命中率'), 'daily fingerprint preview must not show candy hit rate caption');
  assert.ok(texts.includes('gpt-6.3-astra'));
  assert.ok(texts.includes('2 / 2 次候选一致'));
  assert.ok(texts.includes('候选一致'));
  assert.ok(texts.includes('候选变动 / 路由不符'));
  const historyCompareBtn = ui.descendants(ui.elements.get('history-batch-actions'), 'button').find(b => b.className.includes('batch-compare-trigger'));
  assert.equal(historyCompareBtn.hidden, true, 'daily automatic fingerprint preview must hide batch-compare button');
});
