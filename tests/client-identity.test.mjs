import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveClientIdentityHeaders, applyClaudeCodeBody, upgradeClaudeCodeUserAgent, isClaudeCodeClientRejection, CLAUDE_CODE_SYSTEM_TEXT } from "../lib/client-shapes.mjs";
import { normalizeClientIdentity, readClientIdentity, isClaudeSeriesModel, autoClientIdentityForModel } from "../lib/client-identity.mjs";
import { normalizeParameters } from "../lib/test-parameters.mjs";
import { Gateway, buildGenerationRequest } from "../lib/gateway.mjs";
import { sampleFingerprint } from "../lib/fingerprint-sample.mjs";
import { RunStore } from "../lib/store.mjs";
import { Runner } from "../lib/runner.mjs";
import { Favorites, comparisonKey, restoreFavoritesState } from "../lib/favorites.mjs";
import { ConfigTransfer, configDigest } from "../lib/config-transfer.mjs";
import { originalConditions } from "../lib/retest.mjs";
import { conditionProfile, recentTrend } from "../lib/comparison.mjs";
import { enhancementSetup } from "./enhancement-helpers.mjs";
import { fingerprintGateway, numberReply } from "./fingerprint-helpers.mjs";
import { uiHarness } from "./ui-harness.mjs";
import { temporary, waitFor, FIXTURE_HTML } from "./helpers.mjs";

test("resolveClientIdentityHeaders reads client-shapes.json, blocks unsafe headers, and falls back when missing", async t => {
  const dir = await temporary(t);
  assert.deepEqual(await resolveClientIdentityHeaders("default", { configDir: dir, session: "sess-1" }), {});
  assert.throws(() => normalizeClientIdentity("invalid"), error => error.status === 400);

  const fallback = await resolveClientIdentityHeaders("codex", { configDir: dir, session: "sess-fallback" });
  assert.equal(fallback.originator, "Codex Desktop");
  assert.match(fallback["user-agent"], /^Codex Desktop\//);
  assert.equal(fallback.session_id, "sess-fallback");

  const claudeFallback = await resolveClientIdentityHeaders("claude-code", { configDir: dir, session: "sess-claude" });
  assert.match(claudeFallback["user-agent"], /^claude-cli\//);
  assert.equal(claudeFallback["x-app"], "cli");
  assert.equal(claudeFallback["anthropic-version"], "2023-06-01");
  assert.equal(claudeFallback.session_id, undefined, "Claude Code identity must not inject Codex session_id");

  await writeFile(join(dir, "client-shapes.json"), JSON.stringify({
    codex: {
      Originator: ["Codex Desktop"],
      "User-Agent": ["Codex Desktop/0.177.4 (Windows 10.0.26300; x86_64) unknown (Codex Desktop; 26.1209.41427)"],
      "X-Codex-Beta-Features": ["remote_compaction_v2"],
      "X-Codex-Exclude": ["tools,usage.attribution"],
      Authorization: ["Bearer should-never-pass"],
      "X-Magpie-Account": ["evil-override"],
      "X-Bad-Value": ["line1\r\nEvil: 1"],
    },
    "claude-code": {
      "Anthropic-Dangerous-Direct-Browser-Access": ["true"],
      "Anthropic-Version": ["2023-06-01"],
      "User-Agent": ["claude-cli/2.1.337 (external, cli)"],
      "X-App": ["cli"],
      "X-Stainless-Os": ["Windows"],
      "X-Api-Key": ["sk-should-never-pass"],
      "X-Magpie-Session": ["evil-session"],
    },
  }));
  const loaded = await resolveClientIdentityHeaders("codex", { configDir: dir, session: "sess-live" });
  assert.equal(loaded.originator, "Codex Desktop");
  assert.equal(loaded["user-agent"], "Codex Desktop/0.177.4 (Windows 10.0.26300; x86_64) unknown (Codex Desktop; 26.1209.41427)");
  assert.equal(loaded["x-codex-beta-features"], "remote_compaction_v2");
  assert.equal(loaded["x-codex-exclude"], "tools,usage.attribution");
  assert.equal(loaded.session_id, "sess-live");
  assert.equal(loaded.authorization, undefined);
  assert.equal(loaded["x-magpie-account"], undefined);
  assert.equal(loaded["x-bad-value"], undefined);

  const loadedClaude = await resolveClientIdentityHeaders("claude-code", { configDir: dir, session: "sess-claude-live" });
  assert.equal(loadedClaude["user-agent"], "claude-cli/2.1.337 (external, cli)");
  assert.equal(loadedClaude["x-app"], "cli");
  assert.equal(loadedClaude["x-stainless-os"], "Windows");
  assert.equal(loadedClaude["anthropic-dangerous-direct-browser-access"], "true");
  assert.equal(loadedClaude.session_id, undefined);
  assert.equal(loadedClaude["x-api-key"], undefined);
  assert.equal(loadedClaude["x-magpie-session"], undefined);
});

test("Gateway.generate and sampleFingerprint replace user-agent cleanly without duplication when clientIdentity is codex", async t => {
  const configDir = await temporary(t);
  const shapeUA = "Codex Desktop/0.177.4 (Windows 10.0.26300; x86_64) unknown (Codex Desktop; 26.1209.41427)";
  await writeFile(join(configDir, "client-shapes.json"), JSON.stringify({
    codex: {
      Originator: ["Codex Desktop"],
      "User-Agent": [shapeUA],
      "X-Codex-Beta-Features": ["remote_compaction_v2"],
    },
  }));
  const upstream = await fingerprintGateway(t, {
    handler: ({ payload, complete }) => {
      const prompt = payload.messages?.[0]?.content || payload.input?.[0]?.content || "";
      complete(prompt.includes("pelican") ? FIXTURE_HTML : numberReply(320));
    },
  });
  const gateway = new Gateway({ url: upstream.url, configDir });

  // 1. Default generation preserves plugin User-Agent and omits Codex headers.
  await gateway.generate({ model: "fixture/chat", messages: [{ role: "user", content: "pelican" }], stream: true });
  const defaultGen = upstream.seen.requests.at(-1).headers;
  assert.match(defaultGen["user-agent"], /^magpie-pelican-bench\//);
  assert.equal(defaultGen.originator, undefined);
  assert.equal(defaultGen.session_id, undefined);

  // 2. Codex generation replaces User-Agent (single value, no comma concatenation) and sets Originator/X-Codex/session_id.
  await gateway.generate(
    { model: "fixture/chat", messages: [{ role: "user", content: "pelican" }], stream: true },
    { clientIdentity: "codex", session: "session-gen-1" },
  );
  const codexGen = upstream.seen.requests.at(-1).headers;
  assert.equal(codexGen["user-agent"], shapeUA);
  assert.ok(!codexGen["user-agent"].includes("magpie-pelican-bench"));
  assert.equal(codexGen.originator, "Codex Desktop");
  assert.equal(codexGen["x-codex-beta-features"], "remote_compaction_v2");
  assert.equal(codexGen.session_id, "session-gen-1");

  // 3. Fingerprint sampling replaces User-Agent cleanly under codex and keeps default under default.
  await sampleFingerprint(
    gateway,
    { model: "fixture/responses", api: "responses", effort: "", maxTokens: 1024, strict: false, serviceTier: "default", account: "", clientIdentity: "codex" },
    { prompt: "list 320 numbers", expected_count: 320 },
  );
  const codexFp = upstream.seen.requests.at(-1).headers;
  assert.equal(codexFp["user-agent"], shapeUA);
  assert.ok(!codexFp["user-agent"].includes("magpie-pelican-bench"));
  assert.equal(codexFp.originator, "Codex Desktop");
  assert.equal(codexFp["x-codex-beta-features"], "remote_compaction_v2");
  assert.ok(codexFp.session_id);

  await sampleFingerprint(
    gateway,
    { model: "fixture/responses", api: "responses", effort: "", maxTokens: 1024, strict: false, serviceTier: "default", account: "" },
    { prompt: "list 320 numbers", expected_count: 320 },
  );
  const defaultFp = upstream.seen.requests.at(-1).headers;
  assert.match(defaultFp["user-agent"], /^magpie-pelican-bench\//);
  assert.equal(defaultFp.originator, undefined);
});

test("normalizeParameters canonicalizes default clientIdentity by omission and preserves codex", () => {
  assert.deepEqual(normalizeParameters("candy", { maxTokens: 0, timeoutMs: 0, concurrency: 0, clientIdentity: "default" }), {
    maxTokens: 0, timeoutMs: 0, concurrency: 0, api: "auto",
  });
  assert.deepEqual(normalizeParameters("candy", { maxTokens: 0, timeoutMs: 0, concurrency: 0, clientIdentity: "codex" }), {
    maxTokens: 0, timeoutMs: 0, concurrency: 0, api: "auto", clientIdentity: "codex",
  });
  assert.deepEqual(normalizeParameters("candy", { maxTokens: 0, timeoutMs: 0, concurrency: 0, clientIdentity: "claude-code" }), {
    maxTokens: 0, timeoutMs: 0, concurrency: 0, api: "auto", clientIdentity: "claude-code",
  });
  assert.throws(() => normalizeParameters("pelican", { clientIdentity: "claude" }), error => error.status === 400);
});

test("runner, retest, comparison, favorites, and config-transfer preserve codex clientIdentity end-to-end", async t => {
  const configDir = await temporary(t);
  await writeFile(join(configDir, "client-shapes.json"), JSON.stringify({
    codex: { Originator: ["Codex Desktop"], "User-Agent": ["Codex Desktop/0.177.4 (Windows 10.0.26300; x86_64)"] },
  }));
  const upstream = await fingerprintGateway(t, {
    handler: ({ payload, complete }) => {
      const prompt = payload.messages?.find(m => m.role === "user")?.content || payload.input?.[0]?.content || "";
      complete(prompt.includes("不放回") ? "最终答案：21" : FIXTURE_HTML);
    },
  });
  const dir = await temporary(t);
  const store = new RunStore(dir); await store.init();
  const gateway = new Gateway({ url: upstream.url, configDir });
  const runner = new Runner({ store, gateway });
  const favorites = new Favorites({ dir, runner }); await favorites.init();
  t.after(async () => { await favorites.close(); await runner.close(); });

  // Run with codex and verify retest preserves clientIdentity
  const [created] = await runner.submit({ kind: "candy", maxTokens: 128, clientIdentity: "codex", models: [{ id: "fixture/chat", effort: "" }] });
  await waitFor(() => runner.get(created.id).status === "completed");
  const finished = runner.get(created.id);
  assert.equal(finished.clientIdentity, "codex");
  assert.equal(upstream.seen.requests.at(-1).headers.originator, "Codex Desktop");

  const catalogModel = (await runner.models()).find(m => m.id === "fixture/chat");
  const cond = originalConditions(finished, catalogModel);
  assert.equal(cond.clientIdentity, "codex");

  const retestRes = await runner.retest({ runIds: [finished.id], operationId: randomUUID() });
  await waitFor(() => runner.get(retestRes.runs[0].id).status === "completed");
  assert.equal(runner.get(retestRes.runs[0].id).clientIdentity, "codex");
  assert.equal(upstream.seen.requests.at(-1).headers.originator, "Codex Desktop");

  // Condition profiles & trend separate codex vs default
  const defaultRecord = { ...finished, id: randomUUID(), clientIdentity: undefined };
  assert.equal(conditionProfile(finished).clientIdentity, "codex");
  assert.equal(conditionProfile(defaultRecord).clientIdentity, "default");
  assert.equal(recentTrend(finished, [finished, defaultRecord]).attempts, 1);

  // Favorites, savePlan, comparisonKey & dispatch
  const fav = await favorites.save({ modelId: "fixture/chat", maxTokens: 128, clientIdentities: { candy: "codex" } });
  assert.deepEqual(fav.clientIdentities, { pelican: "default", candy: "codex" });
  assert.notEqual(
    comparisonKey(fav, "candy", catalogModel),
    comparisonKey({ ...fav, clientIdentities: undefined }, "candy", catalogModel),
  );
  await favorites.savePlan({ favoriteIds: [fav.id], kinds: ["pelican"], parameters: { clientIdentity: "codex" } });
  const restored = restoreFavoritesState(structuredClone(favorites.state));
  assert.deepEqual(restored.favorites[0].clientIdentities, { pelican: "codex", candy: "codex" });

  const dispatched = await favorites.run({ ids: [fav.id], kinds: ["candy"] });
  await waitFor(() => runner.get(dispatched.runs[0].id).status === "completed");
  assert.equal(readClientIdentity(runner.get(dispatched.runs[0].id)), "codex");
  assert.equal(upstream.seen.requests.at(-1).headers.originator, "Codex Desktop");
});

test("ConfigTransfer exports and imports clientIdentities and rejects invalid clientIdentity values", async t => {
  const env = await enhancementSetup(t), config = new ConfigTransfer(env);
  const fav = await env.favorites.save({
    modelId: "fixture/one",
    clientIdentities: { candy: "codex", pelican: "default" },
    fingerprint: { clientIdentity: "codex" },
  });
  const doc = config.export({ shareMode: true });
  assert.deepEqual(doc.payload.favorites[0].parameters.clientIdentities, { pelican: "default", candy: "codex" });
  assert.equal(doc.payload.favorites[0].fingerprint.clientIdentity, "codex");

  await env.favorites.save({ id: fav.id, modelId: fav.modelId, clientIdentities: { candy: "default", pelican: "default" }, fingerprint: { clientIdentity: "default" } });
  assert.equal(env.favorites.state.favorites[0].clientIdentities, undefined);
  assert.equal(env.favorites.state.favorites[0].fingerprint.clientIdentity, undefined);

  const preview = await config.preview({ document: doc, choices: { targets: { "target-1": "overwrite" } } });
  await config.apply({ token: preview.token, confirm: true });
  assert.deepEqual(env.favorites.state.favorites[0].clientIdentities, { pelican: "default", candy: "codex" });
  assert.equal(env.favorites.state.favorites[0].fingerprint.clientIdentity, "codex");

  doc.payload.favorites[0].parameters.clientIdentities.candy = "invalid";
  doc.digest = configDigest(doc.payload);
  assert.throws(() => config.validate(doc), error => error.status === 400);
});

test("UI client-identity control omits default and sends codex across pelican, fingerprint, and candy", async t => {
  const created = [];
  const model = { id: "fixture/one", name: "Fixture One", provider: "fixture", providerName: "Fixture", efforts: [] };
  const boot = { models: [model], runs: [], defaultPrompt: "animate", candyAvailable: true, fingerprintAvailable: true, favoritesAvailable: true, favorites: { favorites: [], plans: [], concurrency: 3 } };
  const ui = await uiHarness({
    bootstrap: boot,
    create: body => {
      created.push(body);
      return { runs: [{ id: randomUUID(), batchId: randomUUID(), kind: body.kind || "pelican", model: model.id, modelName: model.name, status: "queued", createdAt: new Date().toISOString(), ...(body.clientIdentity ? { clientIdentity: body.clientIdentity } : {}) }] };
    },
  });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);
  const pick = ui.descendants(ui.elements.get("model-list"), "input")[0];
  pick.checked = true; await pick.fire("change");

  // Default omits clientIdentity
  assert.equal(ui.elements.get("client-identity").value, "default");
  assert.equal(ui.elements.get("client-identity-help").hidden, true);
  await ui.elements.get("generate").fire("click");
  assert.equal(Object.hasOwn(created.at(-1), "clientIdentity"), false);

  // Switching to codex shows help and sends clientIdentity: "codex" across all 3 modes
  ui.elements.get("client-identity").value = "codex";
  await ui.elements.get("client-identity").fire("change");
  assert.equal(ui.elements.get("client-identity-help").hidden, false);
  await ui.elements.get("generate").fire("click");
  assert.equal(created.at(-1).clientIdentity, "codex");

  await ui.elements.get("fingerprint-tab").fire("click");
  await ui.elements.get("generate").fire("click");
  assert.equal(created.at(-1).kind, "fingerprint");
  assert.equal(created.at(-1).clientIdentity, "codex");

  await ui.elements.get("candy-tab").fire("click");
  await ui.elements.get("generate").fire("click");
  assert.equal(created.at(-1).kind, "candy");
  assert.equal(created.at(-1).clientIdentity, "codex");

  // Switching to claude-code updates help text and sends clientIdentity: "claude-code"
  ui.elements.get("client-identity").value = "claude-code";
  await ui.elements.get("client-identity").fire("change");
  assert.equal(ui.elements.get("client-identity-help").hidden, false);
  assert.match(ui.elements.get("client-identity-help").textContent, /Claude Code/);
  await ui.elements.get("generate").fire("click");
  assert.equal(created.at(-1).clientIdentity, "claude-code");
});

test("claude-code clientIdentity works end-to-end across Gateway, sampleFingerprint, Runner, Retest, Comparison, and ConfigTransfer", async t => {
  const configDir = await temporary(t);
  const claudeUA = "claude-cli/2.1.337 (external, cli)";
  await writeFile(join(configDir, "client-shapes.json"), JSON.stringify({
    "claude-code": {
      "Anthropic-Dangerous-Direct-Browser-Access": ["true"],
      "Anthropic-Version": ["2023-06-01"],
      "User-Agent": [claudeUA],
      "X-App": ["cli"],
      "X-Stainless-Os": ["Windows"],
    },
  }));
  const upstream = await fingerprintGateway(t, {
    handler: ({ payload, complete }) => {
      const prompt = payload.messages?.[0]?.content || payload.input?.[0]?.content || "";
      complete(prompt.includes("不放回") ? "最终答案：21" : numberReply(320));
    },
  });
  const dir = await temporary(t);
  const store = new RunStore(dir); await store.init();
  const gateway = new Gateway({ url: upstream.url, configDir });
  const runner = new Runner({ store, gateway });
  t.after(async () => { await runner.close(); });

  const [created] = await runner.submit({ kind: "candy", maxTokens: 128, clientIdentity: "claude-code", models: [{ id: "fixture/chat", effort: "" }] });
  await waitFor(() => runner.get(created.id).status === "completed");
  const finished = runner.get(created.id);
  assert.equal(finished.clientIdentity, "claude-code");
  const genReq = upstream.seen.requests.at(-1);
  const genHeaders = genReq.headers;
  assert.equal(genHeaders["user-agent"], claudeUA);
  assert.equal(genHeaders["x-app"], "cli");
  assert.equal(genHeaders.session_id, undefined);
  assert.equal(genReq.payload.messages[0].role, "system");
  assert.equal(genReq.payload.messages[0].content, CLAUDE_CODE_SYSTEM_TEXT);

  const catalogModel = (await runner.models()).find(m => m.id === "fixture/chat");
  assert.equal(originalConditions(finished, catalogModel).clientIdentity, "claude-code");
  assert.equal(conditionProfile(finished).clientIdentity, "claude-code");
  assert.notEqual(conditionProfile(finished).clientIdentity, conditionProfile({ ...finished, clientIdentity: "codex" }).clientIdentity);

  await sampleFingerprint(
    gateway,
    { model: "fixture/responses", api: "messages", effort: "", maxTokens: 1024, strict: false, serviceTier: "default", account: "", clientIdentity: "claude-code" },
    { prompt: "list 320 numbers", expected_count: 320 },
  );
  const fpHeaders = upstream.seen.requests.at(-1).headers;
  assert.equal(fpHeaders["user-agent"], claudeUA);
  assert.equal(fpHeaders["x-app"], "cli");
  assert.equal(fpHeaders.session_id, undefined);

  const env = await enhancementSetup(t), config = new ConfigTransfer(env);
  await env.favorites.save({ modelId: "fixture/one", clientIdentities: { pelican: "claude-code", candy: "codex" }, fingerprint: { clientIdentity: "claude-code" } });
  const doc = config.export();
  assert.deepEqual(doc.payload.favorites[0].parameters.clientIdentities, { pelican: "claude-code", candy: "codex" });
  assert.equal(doc.payload.favorites[0].fingerprint.clientIdentity, "claude-code");
  const preview = await config.preview({ document: doc, choices: { targets: { "target-1": "overwrite" } } });
  await config.apply({ token: preview.token, confirm: true });
  assert.deepEqual(env.favorites.state.favorites[0].clientIdentities, { pelican: "claude-code", candy: "codex" });
  assert.equal(env.favorites.state.favorites[0].fingerprint.clientIdentity, "claude-code");
});

test("resolveClientIdentityHeaders sanitizes poisoned thread_description metadata, sub-task headers, and stale conversation IDs", async t => {
  const dir = await temporary(t);
  const staleSession = "01a13446-9da4-7d70-888e-f798d22c91ed";
  const staleThread = "01a29664-12db-7f22-836c-e489f08df756";
  const staleTurn = "01a29664-132f-7812-88e9-2988278849bd";
  const bigWorkspaces = Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [
      `E:\\CODE\\Project_${i}\\very_long_private_workspace_path_${"x".repeat(80)}`,
      {
        associated_remote_urls: { company: `ssh://git@internal.corp.local:7011/team/repo-${i}.git` },
        latest_git_commit_hash: "684ee87eed57431a1a97876fbacecd1d9a140e68",
      },
    ]),
  );
  const rawTurnMetadata = JSON.stringify({
    installation_id: "4b8c8129-1e90-4107-b218-6f63042bf393",
    session_id: staleThread,
    thread_id: staleThread,
    agent_name: "/subagent",
    turn_id: staleTurn,
    window_id: `${staleThread}:2`,
    window_number: 2,
    context_window_id: "01a13446-9da7-7c53-aec7-69ca00e22f71",
    request_kind: "turn",
    history_initialization: "warm_fork",
    forked_from_thread_id: staleSession,
    forked_from_ordinal_exclusive: 361,
    root_turn_id: staleTurn,
    thread_source: "thread_description",
    turn_trigger: "thread_description",
    sandbox: "windows_elevated",
    sandbox_mode: "read-only",
    workspaces: bigWorkspaces,
    turn_started_at_unix_ms: 1700000000000,
    analytics_enabled: true,
    model: "gpt-6-luna",
    reasoning_effort: "low",
  });
  assert.ok(rawTurnMetadata.length > 2048, "Test fixture raw metadata must exceed 2048 bytes before workspace stripping");

  await writeFile(join(dir, "client-shapes.json"), JSON.stringify({
    codex: {
      Originator: ["Codex Desktop"],
      "User-Agent": ["Codex Desktop/0.179.0-alpha.5.1 (Windows 10.0.26300; x86_64) unknown (Codex Desktop; 26.1215.41732)"],
      "Session-Id": [staleSession],
      Session_id: ["a88a0831-e991-4c1e-987f-025a43dc7531"],
      "Thread-Id": [staleThread],
      "X-Client-Request-Id": [staleThread],
      "X-Codex-Window-Id": [`${staleThread}:0`],
      "X-Codex-Beta-Features": ["remote_compaction_v2"],
      "X-Codex-Exclude": ["tools,usage.attribution"],
      "X-Codex-Exclude-Stream-Fields": ["delta.sequence_number,reasoning.added.encrypted_content"],
      "X-Codex-Turn-Metadata": [rawTurnMetadata],
      "X-Codex-Parent-Thread-Id": [staleSession],
      "X-Codex-Guardian": ["true"],
      "X-Codex-Image-Turn-Id": [staleTurn],
      "X-Codex-Routing-Hint": ["cheap"],
      "X-Codex-Turn-State": ["opaque"],
      "X-Openai-Subagent": ["worker"],
      "X-Openai-Model": ["gpt-6-luna"],
      "Openai-Model": ["thread_title"],
      "X-Openai-Account-Routing-Override": ["other"],
      "X-Idempotency-Key": ["idem-1"],
      "Chatgpt-Account-Id": ["acct-secret"],
      "Openai-Organization": ["org-secret"],
      Accept: ["application/json"],
      "Accept-Encoding": ["zstd"],
      "X-Affinity": ["sticky-1"],
      "X-Codex-Safety-Buffering-Enabled": ["true"],
    },
    "claude-code": {
      "Anthropic-Version": ["2023-06-01"],
      "User-Agent": ["claude-cli/2.1.337 (external, cli)"],
      "X-App": ["cli"],
      "X-Claude-Code-Session-Id": ["stale-cc-session"],
      "X-Claude-Code-Request-Class": ["subagent"],
      "X-Claude-Code-Agent-Id": ["agent-123"],
      "X-Claude-Code-Parent-Agent-Id": ["agent-root"],
      "X-Claude-Code-Tool": ["image_gen"],
    },
  }));

  const uuidV7Re = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const first = await resolveClientIdentityHeaders("codex", { configDir: dir, session: "bench-sess-1" });
  const second = await resolveClientIdentityHeaders("codex", { configDir: dir, session: "bench-sess-2" });

  assert.equal(first.originator, "Codex Desktop");
  assert.match(first["user-agent"], /^Codex Desktop\/0\.179\.0/);
  assert.equal(first["x-codex-beta-features"], "remote_compaction_v2");
  assert.equal(first["x-codex-exclude"], "tools,usage.attribution");
  assert.equal(first["x-codex-exclude-stream-fields"], "delta.sequence_number,reasoning.added.encrypted_content");
  assert.equal(first.session_id, "bench-sess-1");
  assert.equal(first["session-id"], "bench-sess-1");
  assert.equal(first["thread-id"], "bench-sess-1");
  assert.equal(first["x-codex-window-id"], "bench-sess-1:0");
  assert.match(first["x-client-request-id"], uuidV7Re);
  assert.notEqual(first["x-client-request-id"], staleThread);
  assert.notEqual(first["x-client-request-id"], second["x-client-request-id"]);

  for (const blocked of [
    "x-codex-parent-thread-id",
    "x-codex-guardian",
    "x-codex-image-turn-id",
    "x-codex-routing-hint",
    "x-codex-turn-state",
    "x-openai-subagent",
    "x-openai-model",
    "openai-model",
    "x-openai-account-routing-override",
    "x-idempotency-key",
    "chatgpt-account-id",
    "openai-organization",
    "accept",
    "accept-encoding",
    "x-affinity",
    "x-codex-safety-buffering-enabled",
  ]) {
    assert.equal(first[blocked], undefined, `Blocked header ${blocked} must be stripped`);
  }

  assert.ok(first["x-codex-turn-metadata"], "Sanitized x-codex-turn-metadata should be retained after workspace removal");
  const meta = JSON.parse(first["x-codex-turn-metadata"]);
  assert.equal(meta.installation_id, "4b8c8129-1e90-4107-b218-6f63042bf393");
  assert.equal(meta.session_id, "bench-sess-1");
  assert.equal(meta.thread_id, "bench-sess-1");
  assert.equal(meta.window_id, "bench-sess-1:0");
  assert.equal(meta.window_number, 0);
  assert.equal(meta.request_kind, "turn");
  assert.equal(meta.history_initialization, "new");
  assert.equal(meta.agent_name, "/root");
  assert.match(meta.turn_id, uuidV7Re);
  assert.notEqual(meta.turn_id, staleTurn);
  assert.equal(meta.root_turn_id, meta.turn_id);
  assert.match(meta.context_window_id, uuidV7Re);
  assert.ok(meta.turn_started_at_unix_ms > 1700000000000);
  for (const forbidden of [
    "thread_source",
    "turn_trigger",
    "workspaces",
    "forked_from_thread_id",
    "forked_from_ordinal_exclusive",
    "model",
    "reasoning_effort",
  ]) {
    assert.equal(Object.hasOwn(meta, forbidden), false, `Metadata field ${forbidden} must be omitted`);
  }

  const claude = await resolveClientIdentityHeaders("claude-code", { configDir: dir, session: "cc-bench-1" });
  assert.equal(claude["x-claude-code-session-id"], "cc-bench-1");
  assert.equal(claude["x-claude-code-request-class"], "main");
  assert.equal(claude["x-claude-code-agent-id"], undefined);
  assert.equal(claude["x-claude-code-parent-agent-id"], undefined);
  assert.equal(claude["x-claude-code-tool"], undefined);

  // Malformed X-Codex-Turn-Metadata must be dropped without breaking core identity headers.
  const badDir = await temporary(t);
  await writeFile(join(badDir, "client-shapes.json"), JSON.stringify({
    codex: {
      Originator: ["Codex Desktop"],
      "User-Agent": ["Codex Desktop/0.179.0"],
      "X-Codex-Turn-Metadata": ["not-json"],
    },
  }));
  const badMeta = await resolveClientIdentityHeaders("codex", { configDir: badDir, session: "bench-bad-meta" });
  assert.equal(badMeta.originator, "Codex Desktop");
  assert.equal(badMeta["user-agent"], "Codex Desktop/0.179.0");
  assert.equal(badMeta["x-codex-turn-metadata"], undefined);
});

test("applyClaudeCodeBody and upgradeClaudeCodeUserAgent satisfy strict Claude Code relay checks across all 3 APIs", async t => {
  // Unit checks for applyClaudeCodeBody across messages, responses, chat_completions (idempotent & non-mutating)
  const msgOrig = { model: "x/claude", max_tokens: 16, messages: [{ role: "user", content: "hi" }] };
  const msgInjected = applyClaudeCodeBody("messages", msgOrig);
  assert.equal(msgOrig.system, undefined, "must not mutate original body");
  assert.deepEqual(msgInjected.system, [{ type: "text", text: CLAUDE_CODE_SYSTEM_TEXT }]);
  assert.equal(applyClaudeCodeBody("messages", msgInjected), msgInjected, "idempotent when already present");

  const msgWithStr = applyClaudeCodeBody("messages", { ...msgOrig, system: "Be concise." });
  assert.deepEqual(msgWithStr.system, [{ type: "text", text: CLAUDE_CODE_SYSTEM_TEXT }, { type: "text", text: "Be concise." }]);

  const respInjected = applyClaudeCodeBody("responses", { model: "x/claude", input: "hi" });
  assert.equal(respInjected.instructions, CLAUDE_CODE_SYSTEM_TEXT);
  assert.equal(applyClaudeCodeBody("responses", respInjected), respInjected);

  const chatInjected = applyClaudeCodeBody("chat_completions", { model: "x/claude", messages: [{ role: "user", content: "hi" }] });
  assert.deepEqual(chatInjected.messages[0], { role: "system", content: CLAUDE_CODE_SYSTEM_TEXT });
  assert.equal(chatInjected.messages.length, 2);
  assert.equal(applyClaudeCodeBody("chat_completions", chatInjected), chatInjected);

  // Unit checks for upgradeClaudeCodeUserAgent and isClaudeCodeClientRejection
  assert.equal(upgradeClaudeCodeUserAgent({ "user-agent": "claude-cli/1.0.0 (external, cli)" })["user-agent"], "claude-cli/2.1.355 (external, cli)");
  assert.equal(upgradeClaudeCodeUserAgent({ "user-agent": "claude-cli/2.1.337 (external, cli)" })["user-agent"], "claude-cli/2.1.355 (external, cli)");
  const newer = { "user-agent": "claude-cli/2.1.360 (external, cli)" };
  assert.equal(upgradeClaudeCodeUserAgent(newer), newer, "must not downgrade newer claude-cli UA");
  assert.equal(isClaudeCodeClientRejection(403, "本站 Claude 模型仅支持最新 Claude Code 客户端使用，请升级客户端至最新版本后重试"), true);
  assert.equal(isClaudeCodeClientRejection(403, "Invalid API key"), false);
  assert.equal(isClaudeCodeClientRejection(503, "client_not_allowed"), false);

  // Integration: strict relay requiring BOTH modern claude-cli >= 2.1.350 AND Claude Code system block
  const configDir = await temporary(t);
  await writeFile(join(configDir, "client-shapes.json"), JSON.stringify({
    "claude-code": {
      "Anthropic-Version": ["2023-06-01"],
      "User-Agent": ["claude-cli/1.0.0 (external, cli)"],
      "X-App": ["cli"],
    },
  }));
  const strictRelay = await fingerprintGateway(t, {
    handler: ({ req, payload, res, complete }) => {
      const path = req.url || "";
      const ua = req.headers["user-agent"] || "";
      const uaMatch = /^claude-cli\/(\d+)\.(\d+)\.(\d+)/.exec(ua);
      const modernUa = Boolean(uaMatch && (Number(uaMatch[1]) > 2 || (Number(uaMatch[1]) === 2 && Number(uaMatch[3]) >= 350)));
      const hasSystem = path.includes("messages")
        ? Array.isArray(payload.system) && payload.system.some(b => /You are Claude Code/i.test(b?.text || ""))
        : path.includes("responses")
          ? typeof payload.instructions === "string" && /You are Claude Code/i.test(payload.instructions)
          : Array.isArray(payload.messages) && payload.messages.some(m => m.role === "system" && /You are Claude Code/i.test(m.content || ""));
      if (!modernUa || !hasSystem) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "client_not_allowed", message: "本站 Claude 模型仅支持最新 Claude Code 客户端使用，请升级客户端至最新版本后重试" } }));
        return;
      }
      complete(path.includes("messages") || payload.input ? numberReply(320) : FIXTURE_HTML);
    },
  });
  const gateway = new Gateway({ url: strictRelay.url, configDir });

  // 1. Gateway.generate on messages: injects system on first call, upgrades stale 1.0.0 UA on 403 retry and succeeds
  const msgBuilt = buildGenerationRequest(`${strictRelay.url}/v1`, { id: "fixture/messages", efforts: [] }, { prompt: "draw pelican", maxTokens: 512, api: "messages" });
  let genContent = "";
  const genOut = await gateway.generate(msgBuilt, { clientIdentity: "claude-code", onChunk: chunk => { genContent += chunk.content || ""; } });
  assert.ok(genContent.length > 0);
  assert.equal(genOut.api, "messages");
  assert.equal(strictRelay.seen.requests.length, 2, "stale 1.0.0 UA triggers single retry with upgraded 2.1.355 UA");
  assert.equal(strictRelay.seen.requests[0].payload.system[0].text, CLAUDE_CODE_SYSTEM_TEXT);
  assert.equal(strictRelay.seen.requests[1].headers["user-agent"], "claude-cli/2.1.355 (external, cli)");

  // 1b. Gateway.generate on chat_completions: injects system role message + upgrades stale UA on 403 retry
  const beforeChat = strictRelay.seen.requests.length;
  const chatBuilt = buildGenerationRequest(`${strictRelay.url}/v1`, { id: "fixture/chat", efforts: [] }, { prompt: "draw pelican", maxTokens: 512, api: "chat_completions" });
  let chatContent = "";
  await gateway.generate(chatBuilt, { clientIdentity: "claude-code", onChunk: chunk => { chatContent += chunk.content || ""; } });
  assert.ok(chatContent.includes("<svg"));
  const chatReqs = strictRelay.seen.requests.slice(beforeChat);
  assert.equal(chatReqs.length, 2);
  assert.deepEqual(chatReqs[0].payload.messages[0], { role: "system", content: CLAUDE_CODE_SYSTEM_TEXT });
  assert.equal(chatReqs[1].headers["user-agent"], "claude-cli/2.1.355 (external, cli)");

  // 2. sampleFingerprint on messages: first attempt has NO system prompt (preserves normal calibration);
  //    on 403 client_not_allowed, retries once with Claude Code system block + upgraded UA and succeeds!
  const beforeFp = strictRelay.seen.requests.length;
  const fpSample = await sampleFingerprint(
    gateway,
    { model: "fixture/messages", api: "messages", effort: "", maxTokens: 1024, strict: false, serviceTier: "default", account: "", clientIdentity: "claude-code" },
    { prompt: "list 320 numbers", expected_count: 320 },
  );
  assert.equal(fpSample.state, "complete");
  const fpReqs = strictRelay.seen.requests.slice(beforeFp);
  assert.equal(fpReqs.length, 2);
  assert.equal(fpReqs[0].payload.system, undefined, "fingerprint first attempt stays prompt-free for normal relays");
  assert.equal(fpReqs[1].payload.system[0].text, CLAUDE_CODE_SYSTEM_TEXT);
  assert.equal(fpReqs[1].headers["user-agent"], "claude-cli/2.1.355 (external, cli)");

  // 3. sampleFingerprint on responses: retries once with Claude Code instructions + upgraded UA and succeeds!
  const beforeResp = strictRelay.seen.requests.length;
  const fpResp = await sampleFingerprint(
    gateway,
    { model: "fixture/responses", api: "responses", effort: "", maxTokens: 1024, strict: false, serviceTier: "default", account: "", clientIdentity: "claude-code" },
    { prompt: "list 320 numbers", expected_count: 320 },
  );
  assert.equal(fpResp.state, "complete");
  const respReqs = strictRelay.seen.requests.slice(beforeResp);
  assert.equal(respReqs.length, 2);
  assert.equal(respReqs[0].payload.instructions, undefined);
  assert.equal(respReqs[1].instructions ?? respReqs[1].payload.instructions, CLAUDE_CODE_SYSTEM_TEXT);
  assert.equal(respReqs[1].headers["user-agent"], "claude-cli/2.1.355 (external, cli)");
});

test("isClaudeSeriesModel and UI auto-switch Claude models to claude-code while returning Codex/other models to follow-global", async t => {
  // 1. Unit checks for model family detection (must ignore provider name containing Claude and non-Claude cc-format models)
  assert.equal(isClaudeSeriesModel({ id: "xingchiapi/claude-opus-5-5", name: "Claude Opus 5.5 · 星驰", provider: "xingchiapi", providerName: "星驰" }), true);
  assert.equal(isClaudeSeriesModel({ id: "any/claude-fable-5-2", name: "Claude Fable 5.2", provider: "any", providerName: "Any" }), true);
  assert.equal(isClaudeSeriesModel({ id: "xingchiapi/gpt-6.3-astra", name: "GPT-6.3 Astra · 星驰", provider: "xingchiapi", providerName: "星驰" }), false);
  assert.equal(isClaudeSeriesModel({ id: "keyruo/gpt-5.3-codex", name: "GPT-5.3 Codex", provider: "keyruo", providerName: "KeyRuo" }), false);
  assert.equal(isClaudeSeriesModel({ id: "any/gemini-4-neon-cc-format", name: "gemini-4-neon-cc-format · Any", provider: "any", providerName: "Any" }), false);
  assert.equal(isClaudeSeriesModel({ id: "claude-hub/gpt-6.3-astra", name: "GPT-6.3 Astra · Claude中转", provider: "claude-hub", providerName: "Claude中转" }), false);
  assert.equal(autoClientIdentityForModel({ id: "xingchiapi/claude-opus-5-5", provider: "xingchiapi" }), "claude-code");
  assert.equal(autoClientIdentityForModel({ id: "xingchiapi/gpt-6.3-astra", provider: "xingchiapi" }), "");

  // 2. UI integration: global identity stays untouched ("codex") across switching Claude <-> Codex/other models on same provider
  const submitted = [];
  const savedFavorites = [];
  const models = [
    { id: "xingchiapi/claude-opus-5-5", name: "Claude Opus 5.5 · 星驰", provider: "xingchiapi", providerName: "星驰", efforts: [] },
    { id: "xingchiapi/gpt-6.3-astra", name: "GPT-6.3 Astra · 星驰", provider: "xingchiapi", providerName: "星驰", efforts: [] },
    { id: "any/gemini-4-neon-cc-format", name: "gemini-4-neon-cc-format · Any", provider: "any", providerName: "Any", efforts: [] },
  ];
  const settingsState = {
    revision: 0,
    manual: {
      pelican: { maxTokens: 64000, timeoutMs: 600000, concurrency: 2, prompt: "draw", api: "auto", clientIdentity: "codex" },
      candy: { maxTokens: 64000, timeoutMs: 600000, concurrency: 3, api: "auto", clientIdentity: "codex" },
      fingerprint: { maxTokens: 64000, timeoutMs: 600000, concurrency: 3, api: "auto", strict: false, serviceTier: "default", clientIdentity: "codex" },
    },
    retention: { days: 7 },
    progressNotice: { enabled: true },
    clientIdentityByProvider: { xingchiapi: "claude-code" },
    presets: [],
  };
  const ui = await uiHarness({
    bootstrap: { version: "1.3.1", models, runs: [], defaultPrompt: "draw", accountsAvailable: true, favoritesAvailable: true, settings: settingsState, settingsCapabilities: { memory: true, retention: true } },
    create: async body => {
      submitted.push(body);
      return { runs: (body.targets || body.models).map((item, i) => ({ id: `r-${submitted.length}-${i}`, batchId: `b-${submitted.length}`, kind: "pelican", model: item.modelId || item.id, status: "queued", createdAt: new Date().toISOString() })) };
    },
    settings: async (_path, options) => {
      if (!options.body) return { settings: settingsState };
      const req = JSON.parse(options.body);
      settingsState.revision++;
      return { revision: settingsState.revision, changed: req.patch };
    },
    favorites: async (path, body) => {
      if (path === "api/favorites/save") savedFavorites.push(body);
      return { enabled: true, concurrency: 3, favorites: [], plans: [] };
    },
  });
  t.after(() => ui.closeStream());
  await waitFor(() => !ui.elements.get("generate").disabled);
  assert.equal(ui.elements.get("client-identity").value, "codex");

  const checkbox = modelId => ui.descendants(ui.elements.get("model-list"), "input").find(el => el.value === modelId);
  const idSelectFor = modelId => ui.descendants(ui.elements.get("selected-models"), "select").find(el => el.className === "selected-identity-select" && el.dataset.modelId === modelId);

  // 2a. Select Claude model -> auto switches to claude-code; global remains codex
  checkbox("xingchiapi/claude-opus-5-5").checked = true;
  await checkbox("xingchiapi/claude-opus-5-5").fire("change");
  assert.equal(idSelectFor("xingchiapi/claude-opus-5-5")?.value, "claude-code");
  assert.equal(ui.elements.get("client-identity").value, "codex", "global client identity must remain unchanged");
  await ui.elements.get("generate").fire("click");
  await waitFor(() => submitted.length === 1);
  assert.equal(submitted[0].clientIdentity, "codex");
  assert.equal(submitted[0].targets[0].clientIdentity, "claude-code");

  // 2b. Switch same provider (xingchiapi) from Claude to Codex/GPT -> auto returns to "" (follow global), even though clientIdentityByProvider had claude-code
  checkbox("xingchiapi/claude-opus-5-5").checked = false;
  await checkbox("xingchiapi/claude-opus-5-5").fire("change");
  checkbox("xingchiapi/gpt-6.3-astra").checked = true;
  await checkbox("xingchiapi/gpt-6.3-astra").fire("change");
  assert.equal(idSelectFor("xingchiapi/gpt-6.3-astra")?.value, "", "non-Claude model must reset to follow-global");
  assert.equal(ui.elements.get("client-identity").value, "codex");
  await ui.elements.get("generate").fire("click");
  await waitFor(() => submitted.length === 2);
  assert.equal(submitted[1].clientIdentity, "codex");
  assert.equal(submitted[1].targets[0].clientIdentity, undefined, "follow-global omits per-target override so global codex applies");

  // 2c. Mixed selection on same provider + non-Claude cc-format model -> Claude gets claude-code, GPT & Gemini follow global
  checkbox("xingchiapi/claude-opus-5-5").checked = true;
  await checkbox("xingchiapi/claude-opus-5-5").fire("change");
  checkbox("any/gemini-4-neon-cc-format").checked = true;
  await checkbox("any/gemini-4-neon-cc-format").fire("change");
  assert.equal(idSelectFor("xingchiapi/claude-opus-5-5")?.value, "claude-code");
  assert.equal(idSelectFor("xingchiapi/gpt-6.3-astra")?.value, "");
  assert.equal(idSelectFor("any/gemini-4-neon-cc-format")?.value, "");
  await ui.elements.get("generate").fire("click");
  await waitFor(() => submitted.length === 3);
  const byModel = new Map(submitted[2].targets.map(item => [item.modelId, item.clientIdentity]));
  assert.equal(byModel.get("xingchiapi/claude-opus-5-5"), "claude-code");
  assert.equal(byModel.get("xingchiapi/gpt-6.3-astra"), undefined);
  assert.equal(byModel.get("any/gemini-4-neon-cc-format"), undefined);

  // 2d. Add selected to automatic tests preserves auto claude-code for Claude and global codex for non-Claude
  await ui.elements.get("favorite-selected").fire("click");
  await waitFor(() => savedFavorites.length === 3);
  const favByModel = new Map(savedFavorites.map(item => [item.modelId, item.clientIdentities?.pelican]));
  assert.equal(favByModel.get("xingchiapi/claude-opus-5-5"), "claude-code");
  assert.equal(favByModel.get("xingchiapi/gpt-6.3-astra"), "codex");
  assert.equal(favByModel.get("any/gemini-4-neon-cc-format"), "codex");
});
