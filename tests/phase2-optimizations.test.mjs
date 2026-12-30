import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { RunStore } from '../lib/store.mjs';
import { Runner } from '../lib/runner.mjs';
import { Gateway } from '../lib/gateway.mjs';
import { Settings } from '../lib/settings.mjs';
import { ConfigTransfer } from '../lib/config-transfer.mjs';
import { Favorites } from '../lib/favorites.mjs';
import { createBatchCompare, fingerprintBaselines, predictionMatchesRequestedModel } from '../ui/batch-compare.mjs';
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

test('batch-compare prefers target-matched scored fingerprint over downgraded majority and excludes partial runs from baseline votes', async t => {
  // Unit checks for requested-model vs bank display_name normalization
  assert.equal(predictionMatchesRequestedModel({ model: 'keyruo/gpt-6.3-astra', provider: 'keyruo', modelName: 'GPT-6.3 Astra · KeyRuo' }, 'gpt-6.3-astra'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'keyruo/gpt-6.3-astra', provider: 'keyruo', modelName: 'GPT-6.3 Astra · KeyRuo' }, 'gpt-6.2-sol'), false);
  assert.equal(predictionMatchesRequestedModel({ model: 'xingchiapi/claude-opus-5-5', provider: 'xingchiapi', modelName: 'Claude Opus 5.5 · 星驰' }, 'claude-opus-5.5'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'site/deepseek-ai/DeepSeek-V4.1-Flash-1017', provider: 'site' }, 'deepseek-v4.1-flash-1017'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'site/deepseek-v4.1-flash-1214:bonus', provider: 'site' }, 'deepseek-v4.1-flash-1214'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'site/gpt-6.1-sol', provider: 'site' }, 'gpt-6-astra/6.1-sol'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'site/gpt-6-astra', provider: 'site' }, 'gpt-6-astra/6.1-sol'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'site/gpt-6.3-astra', provider: 'site' }, 'gpt-6-astra/6.1-sol'), false);
  // Relay-decorated model IDs / labels & negative tier guards
  assert.equal(predictionMatchesRequestedModel({ model: '77625/抗截断-gemini-4-neon', provider: '77625', modelName: '抗截断-gemini-4-neon · 77625' }, 'gemini-4-neon'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'ag-linux/gemini-4-neon1', provider: 'ag-linux', modelName: 'Gemini 4 Neon 1 · Ag-Linux' }, 'gemini-4-neon'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'any/gemini-4-neon-cc-format', provider: 'any', modelName: 'gemini-4-neon-cc-format · Any' }, 'gemini-4-neon'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'workbuddy/minimax-m4-highspeed', provider: 'workbuddy', modelName: 'MiniMax-M4-Highspeed · WorkBuddy' }, 'minimax-m4'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'other/claude-opus-5-5-a', provider: 'other', modelName: 'claude-opus-5-5-a · Other' }, 'claude-opus-5.5'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'dated/claude-opus-5-5-20260514', provider: 'dated', modelName: 'claude-opus-5-5-20260514 · Dated' }, 'claude-opus-5.5'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'llm/glm-5.3', provider: 'llm' }, 'glm-5.3-flash'), false);
  assert.equal(predictionMatchesRequestedModel({ model: 'llm/glm-5.4-flash', provider: 'llm' }, 'glm-5.4'), false);
  assert.equal(predictionMatchesRequestedModel({ model: 'site/step-1', provider: 'site' }, 'step'), false);
  assert.equal(predictionMatchesRequestedModel({ model: 'site/gpt-4o', provider: 'site' }, 'gpt-4o'), true);
  assert.equal(predictionMatchesRequestedModel({ model: 'site/gpt-4o', provider: 'site' }, 'gpt-4'), false);

  const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: 'test' } });
  t.after(() => ui.closeStream());
  await waitFor(() => !ui.elements.get('generate').disabled);

  let drawerOpen = false, disposeFn = null, activeBankInfo = { sha256: '', models: [] };
  const drawerContent = ui.elements.get('drawer-content');
  const drawerFooter = ui.elements.get('drawer-footer');
  const compare = createBatchCompare(ui.document, {
    resultNames: run => [run.modelName.split(' · ')[0], run.providerName],
    bankInfo: () => activeBankInfo,
    openDrawer: (_title, _origin, _mode, dispose) => {
      drawerOpen = true; disposeFn = dispose;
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
  });

  // Scenario 1: Exact reproduction of the screenshot (1 scored target match vs 1 scored + 2 partial downgraded)
  const base = { batchId: 'b-fp', kind: 'fingerprint', createdAt: '2026-12-30T11:41:36Z', status: 'completed' };
  const linxi = { ...base, id: 'linxi', model: 'k40/gpt-6.3-astra', provider: 'k40', modelName: 'GPT-6.3 Astra · 林夕', providerName: '林夕', fingerprint: { prediction: 'gpt-6.2-sol', probability: 0.7, decision: 'scored' } };
  const fuli = { ...base, id: 'fuli', model: 'apifuli/gpt-6.3-astra', provider: 'apifuli', modelName: 'GPT-6.3 Astra · 福利站', providerName: '福利站', fingerprint: { prediction: 'gpt-6.2-sol', probability: null, decision: 'partial' } };
  const fangzhou = { ...base, id: 'fangzhou', model: 'ai-2/gpt-6.3-astra', provider: 'ai-2', modelName: 'GPT-6.3 Astra · 方舟AI', providerName: '方舟AI', fingerprint: { prediction: 'gpt-6.2-sol', probability: null, decision: 'partial' } };
  const keyruo = { ...base, id: 'keyruo', model: 'keyruo/gpt-6.3-astra', provider: 'keyruo', modelName: 'GPT-6.3 Astra · KeyRuo', providerName: 'KeyRuo', fingerprint: { prediction: 'gpt-6.3-astra', probability: 0.993, decision: 'scored' } };
  const errRun = { ...base, id: 'casa', model: 'casa/gpt-6.3-astra', provider: 'casa', modelName: 'GPT-6.3 Astra · CASA', providerName: 'CASA', status: 'error', upstreamStatus: 401, error: 'HTTP 401' };

  compare.update([linxi, fuli, fangzhou, keyruo, errRun]);
  await compare.button.fire('click');
  const titleText = () => ui.descendants(compare.root).find(el => el.className === 'batch-compare-title').textContent;
  const rowById = id => ui.descendants(compare.root, 'tr').find(tr => tr.dataset.runId === id);
  const badgeText = id => ui.descendants(rowById(id), 'span').find(el => el.className === 'batch-compare-badge')?.textContent;

  assert.match(titleText(), /3 偏离目标\(gpt-6\.3-astra\)/);
  assert.equal(rowById('keyruo').dataset.tone, 'success');
  assert.equal(badgeText('keyruo'), '已完成');
  assert.equal(rowById('linxi').dataset.tone, 'warning');
  assert.equal(badgeText('linxi'), '候选偏离');
  assert.equal(rowById('fuli').dataset.tone, 'warning');
  assert.equal(badgeText('fuli'), '部分偏离');
  assert.equal(rowById('fangzhou').dataset.tone, 'warning');
  assert.equal(badgeText('fangzhou'), '部分偏离');

  // Scenario 2: Even when 2+ SCORED runs downgrade to gpt-6.2-sol, KeyRuo matching gpt-6.3-astra remains the target baseline
  const fuliScored = { ...fuli, fingerprint: { prediction: 'gpt-6.2-sol', probability: 0.999, decision: 'scored' } };
  const fangzhouScored = { ...fangzhou, fingerprint: { prediction: 'gpt-6.2-sol', probability: 0.985, decision: 'scored' } };
  compare.update([linxi, fuliScored, fangzhouScored, keyruo]);
  assert.match(titleText(), /3 偏离目标\(gpt-6\.3-astra\)/);
  assert.equal(rowById('keyruo').dataset.tone, 'success');
  assert.equal(badgeText('keyruo'), '已完成');
  assert.equal(badgeText('fuli'), '候选偏离');

  // Scenario 3: Partial runs alone cannot establish a majority baseline (1 scored + 2 partial => no baseline)
  const partialOnlyBaselines = fingerprintBaselines([linxi, fuli, fangzhou]);
  assert.equal(partialOnlyBaselines.size, 0, 'partial runs must not vote to form a majority baseline');
  compare.update([linxi, fuli, fangzhou]);
  assert.equal(compare.button.textContent, '横向对比');
  assert.equal(badgeText('linxi'), '已完成');
  assert.equal(badgeText('fuli'), '部分结果');

  // Scenario 4: A partial run matching the requested model establishes target baseline, stays green 部分结果, and flags downgraded scored runs
  const keyruoPartial = { ...keyruo, fingerprint: { prediction: 'gpt-6.3-astra', probability: null, decision: 'partial' } };
  compare.update([linxi, fuliScored, keyruoPartial]);
  assert.match(titleText(), /2 偏离目标\(gpt-6\.3-astra\)/);
  assert.equal(rowById('keyruo').dataset.tone, 'success');
  assert.equal(badgeText('keyruo'), '部分结果');
  assert.equal(rowById('linxi').dataset.tone, 'warning');
  assert.equal(badgeText('linxi'), '候选偏离');
  assert.equal(rowById('fuli').dataset.tone, 'warning');
  assert.equal(badgeText('fuli'), '候选偏离');

  // Scenario 5: Multi-model batch isolates baselines per requested model (claude-opus-5-5 is never flagged against gpt-6.3-astra)
  const claudeRun = { ...base, id: 'claude', model: 'xingchi/claude-opus-5-5', provider: 'xingchi', modelName: 'Claude Opus 5.5 · 星驰', providerName: '星驰', fingerprint: { prediction: 'claude-opus-5.5', probability: 0.99, decision: 'scored' } };
  const keyruo2 = { ...keyruo, id: 'keyruo2', model: 'omniai/gpt-6.3-astra', provider: 'omniai', modelName: 'GPT-6.3 Astra · OmniAi', providerName: 'OmniAi' };
  compare.update([keyruo, keyruo2, claudeRun]);
  assert.equal(compare.button.textContent, '横向对比');
  assert.equal(rowById('claude').dataset.tone, 'success');
  assert.equal(badgeText('claude'), '已完成');

  // Scenario 6: Cross-decorator grouping merges relay-decorated model IDs with standard peers
  const neonStd = { ...base, id: 'neon-std', model: 'any/gemini-4-neon', provider: 'any', modelName: 'Gemini 4 Neon · Any', providerName: 'Any', fingerprint: { prediction: 'gemini-4-neon', probability: 0.98, decision: 'scored' } };
  const neonSeat = { ...base, id: 'neon-seat', model: 'ag-linux/gemini-4-neon1', provider: 'ag-linux', modelName: 'Gemini 4 Neon 1 · Ag-Linux', providerName: 'Ag-Linux', fingerprint: { prediction: 'gemini-4-neon', probability: 0.96, decision: 'scored' } };
  const neonPrefixBad = { ...base, id: 'neon-bad', model: '77625/抗截断-gemini-4-neon', provider: '77625', modelName: '抗截断-gemini-4-neon · 77625', providerName: '77625', fingerprint: { prediction: 'gemini-3.5-flash', probability: 0.92, decision: 'scored' } };
  compare.update([neonStd, neonSeat, neonPrefixBad]);
  assert.match(titleText(), /1 偏离目标\(gemini-4-neon\)/);
  assert.equal(rowById('neon-std').dataset.tone, 'success');
  assert.equal(rowById('neon-seat').dataset.tone, 'success');
  assert.equal(rowById('neon-bad').dataset.tone, 'warning');
  assert.equal(badgeText('neon-bad'), '候选偏离');

  // Scenario 7: All-downgraded batch uses installed reference bank catalog when sha256 matches, and skips retroactive judgment on older snapshots
  activeBankInfo = { sha256: 'abc123', models: ['gpt-6.3-astra', 'gpt-6.2-sol'] };
  const fuliBank = { ...fuliScored, bank: { sha256: 'abc123' } };
  const linxiBank = { ...linxi, bank: { sha256: 'abc123' } };
  compare.update([fuliBank, linxiBank, errRun]);
  assert.match(titleText(), /2 偏离目标\(gpt-6\.3-astra\)/);
  assert.equal(rowById('fuli').dataset.tone, 'warning');
  assert.equal(badgeText('fuli'), '候选偏离');
  assert.equal(rowById('linxi').dataset.tone, 'warning');
  assert.equal(badgeText('linxi'), '候选偏离');

  const fuliOldBank = { ...fuliScored, bank: { sha256: 'old999' } };
  const linxiOldBank = { ...linxi, bank: { sha256: 'old999' } };
  compare.update([fuliOldBank, linxiOldBank]);
  assert.equal(compare.button.textContent, '横向对比');
  assert.equal(rowById('fuli').dataset.tone, 'success');
  assert.equal(badgeText('fuli'), '已完成');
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
