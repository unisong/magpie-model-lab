import test from "node:test";
import assert from "node:assert/strict";
import { normalizeThemeMode, resolveEffectiveDark, nextThemeMode, themeButtonLabel } from "../lib/theme.mjs";
import { Settings } from "../lib/settings.mjs";
import { ConfigTransfer, configDigest } from "../lib/config-transfer.mjs";
import { enhancementSetup } from "./enhancement-helpers.mjs";
import { uiHarness } from "./ui-harness.mjs";
import { temporary, waitFor } from "./helpers.mjs";

const model = { id: "fixture/one", name: "Fixture", provider: "fixture", providerName: "Fixture Provider", efforts: [] };
const baseBoot = (extra = {}) => ({
  models: [model], runs: [], defaultPrompt: "animate", dataDir: "test-dir", version: "test", batchCleanup: true,
  ...extra,
});

test("theme helpers normalize modes and cycle cleanly across all three states from both light and dark auto baselines", () => {
  assert.equal(normalizeThemeMode(undefined), "auto");
  assert.equal(normalizeThemeMode(""), "auto");
  assert.equal(normalizeThemeMode("light"), "light");
  assert.equal(normalizeThemeMode("dark"), "dark");
  assert.throws(() => normalizeThemeMode("sepia"), error => error.status === 400);

  assert.equal(resolveEffectiveDark("auto", { autoDark: true }), true);
  assert.equal(resolveEffectiveDark("auto", { autoDark: false }), false);
  assert.equal(resolveEffectiveDark("light", { autoDark: true }), false);
  assert.equal(resolveEffectiveDark("dark", { autoDark: false }), true);

  // Dark auto baseline: auto -> light -> dark -> auto
  assert.equal(nextThemeMode("auto", { autoDark: true }), "light");
  assert.equal(nextThemeMode("light", { autoDark: true }), "dark");
  assert.equal(nextThemeMode("dark", { autoDark: true }), "auto");

  // Light auto baseline: auto -> dark -> light -> auto
  assert.equal(nextThemeMode("auto", { autoDark: false }), "dark");
  assert.equal(nextThemeMode("dark", { autoDark: false }), "light");
  assert.equal(nextThemeMode("light", { autoDark: false }), "auto");

  assert.match(themeButtonLabel("auto", { dark: true, autoDark: true }), /跟随系统.*深色.*浅色/);
  assert.match(themeButtonLabel("light", { dark: false, autoDark: true }), /固定浅色.*深色/);
  assert.match(themeButtonLabel("dark", { dark: true, autoDark: true }), /固定深色.*跟随系统/);
});

test("Settings and ConfigTransfer omit default auto theme, persist manual theme, and reject invalid values", async t => {
  const dir = await temporary(t);
  const settings = new Settings(dir, { defaultPrompt: "animate" });
  await settings.init();
  assert.equal(Object.hasOwn(settings.snapshot(), "theme"), false);
  assert.equal(Object.hasOwn(settings.bootstrap(), "theme"), false);

  await assert.rejects(
    () => settings.save({ expectedRevision: 0, patch: { theme: "invalid" } }),
    error => error.status === 400,
  );

  const savedDark = await settings.save({ expectedRevision: 0, patch: { theme: "dark" } });
  assert.equal(savedDark.changed.theme, "dark");
  assert.equal(settings.bootstrap().theme, "dark");
  await settings.close();

  const reloaded = new Settings(dir, { defaultPrompt: "animate" });
  await reloaded.init();
  assert.equal(reloaded.snapshot().theme, "dark");
  assert.equal(reloaded.bootstrap().theme, "dark");

  await reloaded.save({ expectedRevision: 1, patch: { theme: "auto" } });
  assert.equal(Object.hasOwn(reloaded.snapshot(), "theme"), false);
  assert.equal(Object.hasOwn(reloaded.bootstrap(), "theme"), false);
  await reloaded.close();

  // ConfigTransfer export/import round-trip for explicit theme
  const env = await enhancementSetup(t);
  const transfer = new ConfigTransfer(env);
  await env.settings.save({ expectedRevision: env.settings.snapshot().revision, patch: { theme: "dark" } });
  const exported = transfer.export({ shareMode: true });
  assert.equal(exported.payload.settings.theme, "dark");

  await env.settings.save({ expectedRevision: env.settings.snapshot().revision, patch: { theme: "light" } });
  const preview = await transfer.preview({ document: exported, choices: { settings: { theme: "overwrite" } } });
  await transfer.apply({ token: preview.token, confirm: true });
  assert.equal(env.settings.snapshot().theme, "dark");

  exported.payload.settings.theme = "unsupported";
  exported.digest = configDigest(exported.payload);
  assert.throws(() => transfer.validate(exported), error => error.status === 400);
});

test("UI automatically follows live system prefers-color-scheme and Magpie host theme events in default auto mode", async t => {
  const ui = await uiHarness({ bootstrap: baseBoot(), systemDark: false });
  t.after(() => ui.closeStream());
  await waitFor(() => ui.descendants(ui.elements.get("model-list"), "input").length);

  assert.equal(ui.document.documentElement.dataset.themeMode, "auto");
  assert.equal(ui.document.documentElement.dataset.theme, "light");

  // Live OS switch to dark
  ui.setSystemTheme(true);
  assert.equal(ui.document.documentElement.dataset.theme, "dark");
  assert.equal(ui.document.documentElement.dataset.themeMode, "auto");

  // Live OS switch back to light
  ui.setSystemTheme(false);
  assert.equal(ui.document.documentElement.dataset.theme, "light");

  // Live Magpie host theme postMessage (must come from parent)
  ui.message({ source: {}, data: { magpie: 1, event: "theme", data: { dark: true } } });
  assert.equal(ui.document.documentElement.dataset.theme, "light", "Non-parent messages must be ignored");

  ui.message({ source: ui.parent, data: { magpie: 1, event: "theme", data: { dark: true } } });
  assert.equal(ui.document.documentElement.dataset.theme, "dark");

  ui.message({ source: ui.parent, data: { magpie: 1, event: "theme", data: { dark: false } } });
  assert.equal(ui.document.documentElement.dataset.theme, "light");
});

test("manual theme override locks against system/host changes, persists to settings, and third click returns to auto", async t => {
  const patches = [];
  let rev = 1;
  let storedTheme = "light";
  const settingsData = () => ({
    revision: rev,
    manual: {
      pelican: { maxTokens: 64000, timeoutMs: 600000, concurrency: 2, prompt: "animate", api: "auto" },
      candy: { maxTokens: 64000, timeoutMs: 600000, concurrency: 3, api: "auto" },
      fingerprint: { maxTokens: 64000, timeoutMs: 600000, concurrency: 3, api: "auto", strict: false, serviceTier: "default" },
    },
    retention: { days: 7 },
    progressNotice: { enabled: true },
    ...(storedTheme !== "auto" ? { theme: storedTheme } : {}),
    presets: [],
    presetCatalog: [],
  });

  const ui = await uiHarness({
    bootstrap: baseBoot({
      settings: settingsData(),
      settingsCapabilities: { memory: true, presets: true, retention: true, progressNotice: true },
    }),
    search: "?theme=dark",
    systemDark: true,
    settings: (path, options) => {
      if (path === "api/settings/save") {
        const body = JSON.parse(options.body);
        patches.push(body.patch);
        if (body.patch.theme !== undefined) storedTheme = body.patch.theme;
        rev++;
        return { revision: rev, changed: body.patch, recoveryError: "" };
      }
      return { settings: settingsData(), settingsCapabilities: { memory: true, presets: true, retention: true, progressNotice: true }, recoveryError: "" };
    },
  });
  t.after(() => ui.closeStream());

  // Bootstrap restores persisted manual "light" even though host opened with ?theme=dark
  await waitFor(() => ui.document.documentElement.dataset.themeMode === "light");
  assert.equal(ui.document.documentElement.dataset.theme, "light");

  // While manually locked to light, live OS/host dark events do not override it
  ui.setSystemTheme(true);
  ui.message({ source: ui.parent, data: { magpie: 1, event: "theme", data: { dark: true } } });
  assert.equal(ui.document.documentElement.dataset.theme, "light");

  // Open Local Settings drawer and switch back to auto
  await ui.elements.get("local-settings").fire("click");
  const select = ui.descendants(ui.elements.get("drawer-content"), "select").find(el => el.getAttribute("aria-label") === "外观主题");
  assert.ok(select, "Local settings drawer must expose theme mode selector");
  assert.equal(select.value, "light");
  select.value = "auto";
  await select.fire("change");

  assert.equal(ui.document.documentElement.dataset.themeMode, "auto");
  assert.equal(ui.document.documentElement.dataset.theme, "dark", "Returning to auto immediately adopts current system/host dark state");
  await waitFor(() => patches.some(patch => patch.theme === "auto"));

  // Header button 3-click cycle from auto (dark): light -> dark -> auto
  await ui.elements.get("theme").fire("click");
  assert.equal(ui.document.documentElement.dataset.themeMode, "light");
  assert.equal(ui.document.documentElement.dataset.theme, "light");
  assert.equal(select.value, "light");

  await ui.elements.get("theme").fire("click");
  assert.equal(ui.document.documentElement.dataset.themeMode, "dark");
  assert.equal(ui.document.documentElement.dataset.theme, "dark");

  await ui.elements.get("theme").fire("click");
  assert.equal(ui.document.documentElement.dataset.themeMode, "auto");
  assert.equal(ui.document.documentElement.dataset.theme, "dark");

  // Now auto follows live host changes again
  ui.message({ source: ui.parent, data: { magpie: 1, event: "theme", data: { dark: false } } });
  assert.equal(ui.document.documentElement.dataset.theme, "light");
});
