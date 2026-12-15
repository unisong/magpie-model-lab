import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DEFAULT_PROMPT } from "../lib/gateway.mjs";
import { DEFAULT_PELICAN_PROMPT, PROMPT_TEMPLATES, findPromptTemplate, matchPromptTemplate } from "../lib/prompt-templates.mjs";
import { suiteCatalog, suiteQuestionDetails, selectTasks, taskFor, gradeTask } from "../lib/suites.mjs";
import { conditionProfile } from "../lib/comparison.mjs";
import { originalConditions } from "../lib/retest.mjs";
import { enhancementSetup } from "./enhancement-helpers.mjs";
import { uiHarness } from "./ui-harness.mjs";
import { waitFor } from "./helpers.mjs";

test("PROMPT_TEMPLATES defines 7 offline single-file HTML benchmarks and keeps default compatibility", () => {
  assert.equal(DEFAULT_PELICAN_PROMPT, DEFAULT_PROMPT);
  assert.equal(PROMPT_TEMPLATES.length, 7);
  assert.equal(new Set(PROMPT_TEMPLATES.map(item => item.id)).size, 7);
  for (const tpl of PROMPT_TEMPLATES) {
    assert.ok(tpl.name && tpl.shortLabel && tpl.capability);
    assert.match(tpl.prompt, /\.html/);
    assert.match(tpl.prompt, /不要依赖外部图片、字体、CDN、库或网络/);
    assert.match(tpl.prompt, /只返回 HTML/);
    assert.equal(findPromptTemplate(tpl.id)?.id, tpl.id);
    assert.equal(matchPromptTemplate(tpl.prompt)?.id, tpl.id);
  }
  assert.equal(matchPromptTemplate("custom prompt", DEFAULT_PROMPT), null);
  assert.equal(matchPromptTemplate("boot custom default", "boot custom default")?.id, "pelican-bicycle");
});

test("UI prompt-template selector switches built-in scenes, detects custom edits, and resets to default", async t => {
  const sent = [];
  const model = { id: "fixture/one", name: "Fixture One", provider: "fixture", providerName: "Fixture", efforts: [] };
  const boot = { models: [model], runs: [], defaultPrompt: DEFAULT_PROMPT, candyAvailable: true, fingerprintAvailable: true, favoritesAvailable: true, favorites: { favorites: [], plans: [], concurrency: 3 } };
  const ui = await uiHarness({
    bootstrap: boot,
    create: body => {
      sent.push(body);
      return { runs: [{ id: randomUUID(), batchId: randomUUID(), kind: body.kind || "pelican", model: model.id, status: "queued", createdAt: new Date().toISOString() }] };
    },
  });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  const pick = ui.descendants(ui.elements.get("model-list"), "input")[0];
  pick.checked = true; await pick.fire("change");

  assert.equal(ui.elements.get("prompt-template").value, "pelican-bicycle");
  assert.equal(ui.elements.get("prompt-summary").textContent, "默认");

  // Select mechanical-escapement template
  ui.elements.get("prompt-template").value = "mechanical-escapement";
  await ui.elements.get("prompt-template").fire("change");
  assert.equal(ui.elements.get("prompt").value, findPromptTemplate("mechanical-escapement").prompt);
  assert.equal(ui.elements.get("prompt-summary").textContent, "机械擒纵");
  assert.match(ui.elements.get("prompt-template-help").textContent, /齿轮啮合/);
  await ui.elements.get("generate").fire("click");
  assert.equal(sent.at(-1).prompt, findPromptTemplate("mechanical-escapement").prompt);

  // Manual edit flips selector to custom
  ui.elements.get("prompt").value = "生成一个自定义粒子钟表 HTML";
  await ui.elements.get("prompt").fire("input");
  assert.equal(ui.elements.get("prompt-template").value, "custom");
  assert.equal(ui.elements.get("prompt-summary").textContent, "已编辑");

  // Reset restores default pelican prompt
  await ui.elements.get("reset-prompt").fire("click");
  assert.equal(ui.elements.get("prompt").value, DEFAULT_PROMPT);
  assert.equal(ui.elements.get("prompt-template").value, "pelican-bicycle");
  assert.equal(ui.elements.get("prompt-summary").textContent, "默认");
});

test("logic-variants reasoning suite grades 19, 9, and 7 accurately, runs full suite, retests, and isolates comparison profiles", async t => {
  const catalog = suiteCatalog();
  assert.ok(catalog.some(s => s.id === "shape-choice" && s.questions.length === 1));
  const variantCatalog = catalog.find(s => s.id === "logic-variants" && s.version === "1");
  assert.deepEqual(variantCatalog.questions.map(q => q.id), ["triple-box-pairing", "grouped-key-locks", "ring-lamp-toggle"]);

  const details = suiteQuestionDetails().find(s => s.id === "logic-variants");
  assert.deepEqual(details.questions.map(q => q.expected), [19, 9, 7]);

  for (const [id, expected] of [["triple-box-pairing", 19], ["grouped-key-locks", 9], ["ring-lamp-toggle", 7]]) {
    const task = taskFor("logic-variants", "1", id);
    assert.equal(gradeTask(task, `推导过程...\n最终答案：${expected}`, "stop").grade.verdict, "match");
    assert.equal(gradeTask(task, `推导过程...\n最终答案：${expected + 1}`, "stop").grade.verdict, "mismatch");
  }
  assert.equal(selectTasks({ id: "logic-variants", version: "1" }).length, 3);

  const answers = new Map([["甲盒", 19], ["6 把不同的钥匙", 9], ["11 盏灯", 7]]);
  const { runner } = await enhancementSetup(t, {
    handler({ payload, complete }) {
      const prompt = payload.messages?.[0]?.content || payload.input?.[0]?.content || "";
      for (const [needle, answer] of answers) if (prompt.includes(needle)) return complete(`最终答案：${answer}`);
      complete("最终答案：21");
    },
  });
  const runs = await runner.submit({ kind: "candy", concurrency: 1, suite: { id: "logic-variants", version: "1" }, targets: [{ modelId: "fixture/one" }] });
  assert.equal(runs.length, 3);
  await waitFor(() => runner.list().every(run => run.status === "completed"));
  const saved = await Promise.all(runs.map(run => runner.read(run.id)));
  assert.deepEqual(saved.map(run => [run.task.questionId, run.grade.expected, run.grade.answer, run.grade.verdict]), [
    ["triple-box-pairing", 19, 19, "match"],
    ["grouped-key-locks", 9, 9, "match"],
    ["ring-lamp-toggle", 7, 7, "match"],
  ]);
  assert.notEqual(conditionProfile(saved[0]).testVersion, conditionProfile(saved[1]).testVersion);
  const catalogModel = (await runner.models()).find(m => m.id === "fixture/one");
  assert.equal(originalConditions(saved[0], catalogModel).task.expected, 19);
  const retested = await runner.retest({ operationId: randomUUID(), runIds: [saved[0].id] });
  await waitFor(() => runner.get(retested.runs[0].id).status === "completed");
  assert.equal(runner.get(retested.runs[0].id).grade.verdict, "match");
  assert.equal(runner.get(retested.runs[0].id).grade.expected, 19);
});

test("UI candy-question selector keeps original default and submits logic-variants single or full suite with accurate estimate", async t => {
  const sent = [];
  const model = { id: "fixture/one", name: "Fixture One", provider: "fixture", providerName: "Fixture", efforts: [] };
  const boot = { models: [model], runs: [], defaultPrompt: DEFAULT_PROMPT, candyPrompt: "原糖果题面", candyVersion: "shape-choice-v1", candyAvailable: true, experimentsAvailable: true, fingerprintAvailable: true, favoritesAvailable: true, favorites: { favorites: [], plans: [], concurrency: 3 } };
  const ui = await uiHarness({
    bootstrap: boot,
    search: "?view=candy",
    create: body => {
      sent.push(body);
      return { runs: [{ id: randomUUID(), batchId: randomUUID(), kind: "candy", model: model.id, status: "queued", createdAt: new Date().toISOString() }] };
    },
  });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  const pick = ui.descendants(ui.elements.get("model-list"), "input")[0];
  pick.checked = true; await pick.fire("change");

  assert.equal(ui.elements.get("candy-question").value, "shape-choice");
  assert.equal(ui.elements.get("candy-prompt").textContent, "原糖果题面");
  assert.equal(ui.elements.get("candy-source").hidden, false);
  await ui.elements.get("generate").fire("click");
  assert.equal(sent.at(-1).suite, undefined);

  // Switch to single variant
  ui.elements.get("candy-question").value = "logic-variants:triple-box-pairing";
  await ui.elements.get("candy-question").fire("change");
  assert.match(ui.elements.get("candy-prompt").textContent, /甲盒/);
  assert.equal(ui.elements.get("candy-source").hidden, true);
  assert.match(ui.elements.get("candy-grading-hint").textContent, /19/);
  await ui.elements.get("generate").fire("click");
  assert.deepEqual(sent.at(-1).suite, { id: "logic-variants", version: "1", questionIds: ["triple-box-pairing"] });

  // Switch to all 3 variants
  ui.elements.get("candy-question").value = "logic-variants:*";
  await ui.elements.get("candy-question").fire("change");
  assert.match(ui.elements.get("experiment-estimate").textContent, /^3 份结果/);
  await ui.elements.get("generate").fire("click");
  assert.deepEqual(sent.at(-1).suite, { id: "logic-variants", version: "1" });
});

test("Automatic testing Fingerprint Patrol tab renders candidate consistency/drift and saves fingerprint schedule parameters", async t => {
  const model = { id: "fixture/one", name: "One · Relay", provider: "fixture", providerName: "Relay", efforts: ["high"] };
  const favorite = {
    id: "f1111111-1111-4111-8111-111111111111",
    modelId: model.id, modelName: model.name, provider: model.provider, providerName: model.providerName, available: true,
    effort: "", maxTokens: 64000, timeoutMs: 600000, prompt: DEFAULT_PROMPT,
    generationApis: { candy: "auto", pelican: "auto" },
    fingerprint: { api: "responses", strict: false, serviceTier: "default", account: "", clientIdentity: "codex" },
    concurrency: { candy: 3, pelican: 2, fingerprint: 3 },
  };
  const fpPlan = {
    id: "p1111111-1111-4111-8111-111111111111", revision: 1, favoriteIds: [favorite.id], kinds: ["fingerprint"], enabled: true,
    name: "One · 指纹", mode: "times", times: ["09:00", "12:00", "15:00"], days: [1, 2, 3, 4, 5], timeZone: "Asia/Shanghai",
    today: { date: "2026-12-15", slots: ["09:00", "12:00", "15:00"].map((time, i) => ({ key: `fp-slot-${i}`, label: time, state: "started", runId: `fp-run-${i}` })) },
  };
  const fpRuns = [
    { id: "fp-run-0", batchId: "b0", kind: "fingerprint", source: "automatic", favoriteId: favorite.id, model: model.id, modelName: model.name, provider: model.provider, providerName: model.providerName, status: "completed", createdAt: "2026-12-15T01:00:00Z", plans: [{ id: fpPlan.id, triggerKey: "fp-slot-0" }], fingerprint: { prediction: "GPT-6.3 Astra", probability: 0.91, completed: 3, valid: 3, mismatch: false, samples: [] } },
    { id: "fp-run-1", batchId: "b1", kind: "fingerprint", source: "automatic", favoriteId: favorite.id, model: model.id, modelName: model.name, provider: model.provider, providerName: model.providerName, status: "completed", createdAt: "2026-12-15T04:00:00Z", plans: [{ id: fpPlan.id, triggerKey: "fp-slot-1" }], fingerprint: { prediction: "GPT-6.3 Astra", probability: 0.88, completed: 3, valid: 3, mismatch: false, samples: [] } },
    { id: "fp-run-2", batchId: "b2", kind: "fingerprint", source: "automatic", favoriteId: favorite.id, model: model.id, modelName: model.name, provider: model.provider, providerName: model.providerName, status: "completed", createdAt: "2026-12-15T07:00:00Z", plans: [{ id: fpPlan.id, triggerKey: "fp-slot-2" }], fingerprint: { prediction: "Claude Sonnet 4", probability: 0.85, completed: 3, valid: 3, mismatch: false, samples: [] } },
  ];
  let savedPlanPayload = null;
  const boot = {
    models: [model], runs: fpRuns, defaultPrompt: DEFAULT_PROMPT, candyAvailable: true, fingerprintAvailable: true, favoritesAvailable: true,
    favorites: { favorites: [favorite], plans: [fpPlan], enabled: true, concurrency: 3, maxDailySlots: 24 },
  };
  const ui = await uiHarness({
    bootstrap: boot,
    detail: id => ({ ...fpRuns.find(r => r.id === id), samples: [], analysis: { results: [{ display_name: "GPT-6.3 Astra", probability: 0.91 }] } }),
    favorites: (path, body) => {
      if (path === "api/schedules/save") { savedPlanPayload = body; return { plan: fpPlan }; }
      return boot.favorites;
    },
  });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  await ui.elements.get("favorites-tab").fire("click");
  await ui.elements.get("favorite-fingerprint").fire("click");

  assert.equal(ui.elements.get("favorite-fingerprint").getAttribute("aria-pressed"), "true");
  assert.equal(ui.elements.get("favorite-legend-match").textContent, "候选一致");
  assert.equal(ui.elements.get("favorite-legend-mismatch").textContent, "候选变动 / 路由不符");

  const grid = ui.elements.get("favorite-candy-grid");
  const cardText = ui.descendants(grid).map(el => el.textContent).join(" ");
  assert.match(cardText, /GPT-6\.3 Astra/);
  assert.match(cardText, /检出 2 种候选/);
  assert.match(cardText, /Codex/);

  const bars = ui.descendants(grid, "button").filter(btn => btn.className === "candy-bar");
  assert.deepEqual(bars.map(bar => bar.dataset.verdict), ["match", "match", "mismatch"]);
  assert.match(bars[2].title, /候选变动/);

  // Open fingerprint plan editor and save updated parameters
  const gear = ui.descendants(grid, "button").find(btn => btn.getAttribute("aria-label") === "设置 One 的指纹计划");
  assert.ok(gear, "Fingerprint plan settings button must be present");
  await gear.fire("click");
  assert.equal(ui.elements.get("drawer-title").textContent, "指纹计划");

  const drawer = ui.elements.get("drawer-content");
  const findSelect = labelText => ui.descendants(drawer, "label").find(row => row.children[0]?.textContent === labelText)?.children[1];
  findSelect("服务档位").value = "fast"; await findSelect("服务档位").fire("change");
  findSelect("客户端身份").value = "claude-code"; await findSelect("客户端身份").fire("change");
  const strictCheck = ui.descendants(drawer, "input").find(input => input.getAttribute("aria-label") === "严格采样");
  strictCheck.checked = true; await strictCheck.fire("change");

  const saveBtn = ui.descendants(ui.elements.get("drawer-footer"), "button").find(btn => btn.textContent === "保存计划");
  await saveBtn.fire("click");
  assert.ok(savedPlanPayload);
  assert.deepEqual(savedPlanPayload.kinds, ["fingerprint"]);
  assert.equal(savedPlanPayload.parameters.serviceTier, "fast");
  assert.equal(savedPlanPayload.parameters.clientIdentity, "claude-code");
  assert.equal(savedPlanPayload.parameters.strict, true);
});
