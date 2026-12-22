import test from "node:test";
import assert from "node:assert/strict";
import { uiHarness, confirmClick } from "./ui-harness.mjs";
import { waitFor } from "./helpers.mjs";
import { parameterDefaults } from "../lib/test-parameters.mjs";

test("permanent and paused policies are displayed without falling back to seven days", async () => {
  for (const paused of [false, true]) {
    const ui = await uiHarness({ bootstrap: { version: "retention-fixture", models: [], runs: [], defaultPrompt: "test", retentionDays: null, cleanupPaused: paused } });
    await waitFor(() => ui.elements.get("version").textContent === "retention-fixture");
    assert.equal(ui.elements.get("retention-note").textContent, paused ? "清理已暂停" : "永久保留");
  }
});
test("retention drawer previews shortening and saves only after explicit confirmation", async () => {
  const state = { revision: 0, manual: Object.fromEntries(["pelican", "candy", "fingerprint"].map(k => [k, parameterDefaults(k, "test")])), retention: { days: 30 }, progressNotice: { enabled: true }, presets: [] };
  const calls = []; const ui = await uiHarness({ bootstrap: { models: [], runs: [], defaultPrompt: "test", settings: state, settingsCapabilities: { memory: true, retention: true } }, retention: async (_path, options) => { calls.push(["preview", JSON.parse(options.body)]); return { days: 7, candidateCount: 2, skippedActive: 1, skippedProtected: 1, estimatedMetadataBytes: 100, measuredFileBytes: 500, previewToken: "fixture-token" }; }, settings: async (_path, options) => { const body = JSON.parse(options.body); calls.push(["save", body]); state.revision++; state.retention = body.patch.retention; return { revision: state.revision, changed: { retention: state.retention } }; } });
  await waitFor(() => !ui.elements.get("history-retention").disabled); await ui.elements.get("history-retention").fire("click");
  const controls = () => ui.descendants(ui.elements.get("drawer-content"));
  const days = controls().find(e => e.getAttribute("aria-label") === "保留策略"); days.value = "7"; await days.fire("change");
  await controls().find(e => e.textContent === "预览影响").fire("click"); assert.equal(calls.length, 1);
  const save = controls().find(e => e.textContent === "保存保留策略"); const { completion } = await confirmClick(ui, save); await completion;
  assert.equal(calls[1][1].previewToken, "fixture-token"); assert.equal(calls[1][1].patch.retention.days, 7);
});

test("storage retention shortcut, local-settings retention tab, expanded presets, and immediate expire flow", async t => {
  const state = { revision: 0, manual: Object.fromEntries(["pelican", "candy", "fingerprint"].map(k => [k, parameterDefaults(k, "test")])), retention: { days: 7 }, progressNotice: { enabled: true }, presets: [] };
  const calls = [];
  const runs = [
    { id: "run-old", batchId: "b-old", kind: "candy", model: "fixture/one", modelName: "One", status: "completed", createdAt: "2026-12-01T00:00:00Z", finishedAt: "2026-12-01T00:01:00Z" },
    { id: "run-new", batchId: "b-new", kind: "candy", model: "fixture/one", modelName: "One", status: "completed", createdAt: "2026-12-22T00:00:00Z", finishedAt: "2026-12-22T00:01:00Z" },
  ];
  const ui = await uiHarness({
    bootstrap: { models: [], runs, defaultPrompt: "test", retentionDays: 7, settings: state, settingsCapabilities: { memory: true, retention: true, progressNotice: true } },
    retention: async (path, options) => {
      calls.push([path, options.body ? JSON.parse(options.body) : {}]);
      if (path === "api/retention/preview") return { days: 7, candidateCount: 1, skippedActive: 0, skippedProtected: 0, estimatedMetadataBytes: 120, measuredFileBytes: 400, previewToken: "tok-1" };
      if (path === "api/retention/expire") return { removed: ["run-old"], skippedActive: 0, skippedProtected: 0, errors: [] };
      throw new Error("Unexpected retention path: " + path);
    },
    settings: async (_path, options) => {
      if (!options.body) return { settings: state };
      const body = JSON.parse(options.body);
      state.revision++; state.retention = body.patch.retention;
      return { revision: state.revision, changed: { retention: state.retention } };
    },
  });
  t.after(() => ui.closeStream());
  await waitFor(() => !ui.elements.get("storage-retention").disabled);
  assert.equal(ui.elements.get("storage-retention-note").textContent, "保留 7 天");

  // 1. Open retention directly from Advanced Settings -> storage-retention shortcut
  await ui.elements.get("storage-retention").fire("click");
  assert.equal(ui.elements.get("favorite-drawer").hidden, false);
  assert.equal(ui.elements.get("drawer-title").textContent, "历史保留");
  const controls = () => ui.descendants(ui.elements.get("drawer-content"));
  const select = controls().find(e => e.getAttribute("aria-label") === "保留策略");
  assert.deepEqual(select.children.map(opt => opt.value), ["3", "7", "14", "30", "90", "custom", "permanent"]);
  assert.equal(select.value, "7");

  // 2. Click 立即清理到期记录 -> previews, confirms, calls POST api/retention/expire, and removes expired run
  const expireBtn = controls().find(e => e.textContent === "立即清理到期记录");
  assert.ok(expireBtn && !expireBtn.disabled);
  const pendingExpire = expireBtn.fire("click");
  await waitFor(() => ui.elements.get("confirm-dialog").open);
  await ui.elements.get("confirm-accept").fire("click");
  await pendingExpire;
  assert.ok(calls.some(([p]) => p === "api/retention/preview"));
  assert.ok(calls.some(([p]) => p === "api/retention/expire"));
  assert.equal(ui.elements.get("history-count").textContent, "1 批");
  await ui.elements.get("drawer-close").fire("click");

  // 3. Open Local Settings -> exposes dedicated 历史保留 tab while keeping runtime tab default
  await ui.elements.get("local-settings").fire("click");
  const retentionTab = ui.descendants(ui.elements.get("drawer-content"), "button").find(b => b.id === "phase-local-tab-retention");
  assert.ok(retentionTab, "Local settings must expose 历史保留 tab when retention capability is enabled");
  assert.equal(retentionTab.textContent, "历史保留");
  await retentionTab.fire("click");
  const localSelect = ui.descendants(ui.elements.get("drawer-content"), "select").find(e => e.getAttribute("aria-label") === "保留策略");
  assert.ok(localSelect && localSelect.getClientRects().length > 0);
});
