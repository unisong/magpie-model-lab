import { failureInfo } from "../lib/diagnostics.mjs";
import { readGrade } from "../lib/suites.mjs";
import { clientIdentityLabel, readClientIdentity } from "../lib/client-identity.mjs";

const isActive = run => ["queued", "running"].includes(run?.status);
const fmtSec = ms => ms == null || !Number.isFinite(ms) ? "—" : `${(ms / 1000).toFixed(1)}s`;
const fmtNum = value => value == null || !Number.isFinite(Number(value)) ? "—" : Number(value).toLocaleString("zh-CN");
const totalTokens = run => run?.tokens?.total ?? run?.usage?.total_tokens ?? null;
const elapsedOf = run => isActive(run) && run.startedAt ? Math.max(0, Date.now() - Date.parse(run.startedAt)) : run?.elapsedMs ?? null;

function canonicalModelKey(value) {
  if (typeof value !== "string") return "";
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
}

function cleanRelayDecorators(raw) {
  if (typeof raw !== "string") return "";
  let text = raw.trim()
    .replace(/^(?:\[[^\]]+\]|【[^】]+】|\([^)]+\)|（[^）]+）)\s*/g, "")
    .replace(/^[\u4e00-\u9fff]+[-_\s]+(?=[a-z0-9][a-z0-9._-]{3,})/i, "")
    .replace(/:[^:/]+$/, "");
  let prev = "";
  while (text && text !== prev) {
    prev = text;
    text = text
      .replace(/[-_\s]+(?:cc[-_\s]?format|highspeed|high[-_\s]?speed|nothinking|no[-_\s]?thinking|thinking|online|search|latest|free|vip|bonus|1m|200k)$/i, "")
      .replace(/(?<=\d)[-_\s]+[a-np-z]$/i, "")
      .replace(/^(.+\d.*[-_\s][a-z]{3,})[-_\s]?1$/i, "$1")
      .trim();
  }
  return text;
}

function stripProviderPrefix(model, provider) {
  if (typeof model !== "string") return "";
  const trimmed = model.trim();
  if (!trimmed) return "";
  if (typeof provider === "string" && provider && trimmed.startsWith(`${provider}/`)) {
    return trimmed.slice(provider.length + 1);
  }
  const slash = trimmed.indexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function stripProviderSuffix(name, providerName) {
  if (typeof name !== "string") return "";
  const trimmed = name.trim();
  if (!trimmed) return "";
  if (typeof providerName === "string" && providerName && trimmed.endsWith(` · ${providerName}`)) {
    return trimmed.slice(0, -(providerName.length + 3)).trim();
  }
  return trimmed.split(" · ")[0].trim();
}

function addModelKeyVariants(target, raw, includeDecorated = true) {
  const key = canonicalModelKey(raw);
  if (!key) return;
  target.add(key);
  const withoutDate = key.replace(/-20\d{6}$/, "");
  if (withoutDate && withoutDate !== key) target.add(withoutDate);
  if (includeDecorated) {
    const cleaned = cleanRelayDecorators(raw);
    if (cleaned && cleaned !== raw) addModelKeyVariants(target, cleaned, false);
  }
}

function requestedModelCandidates(run) {
  const keys = new Set();
  const bare = stripProviderPrefix(run?.model, run?.provider).replace(/:[^:/]+$/, "");
  if (bare) {
    addModelKeyVariants(keys, bare, true);
    const segments = bare.split("/").filter(Boolean);
    if (segments.length > 1) addModelKeyVariants(keys, segments[segments.length - 1], true);
  }
  const label = stripProviderSuffix(run?.modelName, run?.providerName);
  if (label) addModelKeyVariants(keys, label, true);
  return keys;
}

function predictionCandidates(prediction) {
  const keys = new Set();
  if (typeof prediction !== "string" || !prediction.trim()) return keys;
  addModelKeyVariants(keys, prediction, false);
  if (prediction.includes("/")) {
    const parts = prediction.split("/").map(part => part.trim()).filter(Boolean);
    const familyPrefix = parts[0]?.match(/^([a-z]+)[-_]/i)?.[1] || "";
    for (const part of parts) {
      addModelKeyVariants(keys, part, false);
      if (familyPrefix && /^\d/.test(part)) addModelKeyVariants(keys, `${familyPrefix}-${part}`, false);
    }
  }
  return keys;
}

export function predictionMatchesRequestedModel(run, prediction) {
  const predKeys = predictionCandidates(prediction);
  if (!predKeys.size) return false;
  const reqKeys = requestedModelCandidates(run);
  for (const key of predKeys) if (reqKeys.has(key)) return true;
  return false;
}

function matchedBankModelsForRun(run, bankModels) {
  if (!Array.isArray(bankModels) || !bankModels.length) return [];
  return bankModels.filter(bm => predictionMatchesRequestedModel(run, bm));
}

function modelGroupKey(run, bankModels = []) {
  if (Array.isArray(bankModels) && bankModels.length) {
    const matched = matchedBankModelsForRun(run, bankModels);
    if (matched.length === 1) return `bank:${canonicalModelKey(matched[0])}`;
  }
  const bare = stripProviderPrefix(run?.model, run?.provider).replace(/:[^:/]+$/, "");
  if (bare) {
    const segments = bare.split("/").filter(Boolean);
    const cleaned = cleanRelayDecorators(segments[segments.length - 1] || bare);
    const key = canonicalModelKey(cleaned).replace(/-20\d{6}$/, "");
    if (key) return key;
  }
  const label = cleanRelayDecorators(stripProviderSuffix(run?.modelName, run?.providerName));
  return canonicalModelKey(label).replace(/-20\d{6}$/, "");
}

function isCompletedFingerprint(run) {
  return Boolean(
    run &&
    run.kind === "fingerprint" &&
    run.status === "completed" &&
    !run.fingerprint?.mismatch &&
    run.routing?.verification !== "mismatch" &&
    run.fingerprint?.prediction,
  );
}

function pickTopPrediction(voters) {
  const stats = new Map();
  for (const run of voters) {
    const pred = run.fingerprint.prediction;
    const prob = Number.isFinite(run.fingerprint.probability) ? run.fingerprint.probability : -1;
    const prev = stats.get(pred) || { count: 0, maxProb: -1 };
    prev.count++;
    if (prob > prev.maxProb) prev.maxProb = prob;
    stats.set(pred, prev);
  }
  let best = "", bestCount = 0, bestProb = -1, tied = false;
  for (const [pred, info] of stats) {
    if (info.count > bestCount) { best = pred; bestCount = info.count; bestProb = info.maxProb; tied = false; }
    else if (info.count === bestCount) {
      tied = true;
      if (info.maxProb > bestProb) { best = pred; bestProb = info.maxProb; }
    }
  }
  return { best, bestCount, tied };
}

export function fingerprintBaselines(members, bankInfo = null) {
  const bankModels = Array.isArray(bankInfo?.models) ? bankInfo.models : Array.isArray(bankInfo) ? bankInfo : [];
  const bankSha = typeof bankInfo?.sha256 === "string" ? bankInfo.sha256 : "";
  const groups = new Map();
  for (const run of members) {
    if (!isCompletedFingerprint(run)) continue;
    const key = modelGroupKey(run, bankModels);
    let list = groups.get(key);
    if (!list) { list = []; groups.set(key, list); }
    list.push(run);
  }
  const baselines = new Map();
  for (const [key, completed] of groups) {
    const scored = completed.filter(run => run.fingerprint?.decision === "scored");
    const partial = completed.filter(run => run.fingerprint?.decision === "partial");
    const scoredTarget = scored.filter(run => predictionMatchesRequestedModel(run, run.fingerprint.prediction));
    if (scoredTarget.length) {
      const { best } = pickTopPrediction(scoredTarget);
      if (best) baselines.set(key, { prediction: best, source: "target" });
      continue;
    }
    const partialTarget = partial.filter(run => predictionMatchesRequestedModel(run, run.fingerprint.prediction));
    if (partialTarget.length) {
      const { best } = pickTopPrediction(partialTarget);
      if (best) baselines.set(key, { prediction: best, source: "target" });
      continue;
    }
    if (bankModels.length) {
      const compatible = completed.filter(run => !bankSha || !run.bank?.sha256 || run.bank.sha256 === bankSha);
      if (compatible.length) {
        const matched = bankModels.filter(bm => compatible.some(run => predictionMatchesRequestedModel(run, bm)));
        if (matched.length === 1) {
          baselines.set(key, { prediction: matched[0], source: "target" });
          continue;
        }
      }
    }
    const { best, bestCount, tied } = pickTopPrediction(scored);
    if (bestCount >= 2 && !tied) baselines.set(key, { prediction: best, source: "majority" });
  }
  return baselines;
}

function rowOutcome(run, baseline) {
  const diagnostic = failureInfo(run);
  if (isActive(run)) {
    if (run.kind === "fingerprint") {
      const done = run.fingerprint?.completed || 0;
      return { text: `采样 ${done}/3`, status: run.status === "running" ? "采样中" : "排队中", tone: "muted", rank: 1 };
    }
    return { text: run.status === "running" ? "进行中" : "排队中", status: run.status === "running" ? "生成中" : "排队中", tone: "muted", rank: 1 };
  }
  if (run.status === "cancelled") return { text: "—", status: "已取消", tone: "muted", rank: 0 };
  if (run.status === "interrupted") return { text: "—", status: "已中断", tone: "warning", rank: 0 };
  if (diagnostic?.abnormal && run.kind !== "candy") {
    return { text: diagnostic.label, status: diagnostic.label, tone: diagnostic.tone || "error", rank: 0 };
  }
  if (run.kind === "fingerprint") {
    const info = run.fingerprint || {};
    const pred = info.prediction || (info.decision === "unscorable" ? "无法评分" : "—");
    const prob = Number.isFinite(info.probability) ? ` ${(info.probability * 100).toFixed(1)}%` : "";
    const matchesTarget = Boolean(info.prediction && predictionMatchesRequestedModel(run, info.prediction));
    const drift = Boolean(baseline && info.prediction && info.prediction !== baseline.prediction && !matchesTarget);
    const partial = info.decision === "partial";
    return {
      text: `${pred}${prob}`,
      status: drift ? (partial ? "部分偏离" : "候选偏离") : partial ? "部分结果" : "已完成",
      tone: drift ? "warning" : "success",
      rank: drift ? (partial ? 0.75 : 0.5) : partial ? 1.5 : 2,
      drift,
      baseline: drift ? baseline : null,
    };
  }
  if (run.kind === "candy") {
    const grade = readGrade(run);
    const verdict = run.status === "completed" ? grade?.verdict || "review" : "incomplete";
    const answer = grade?.answer ?? "—";
    if (verdict === "match") return { text: String(answer), status: "答案匹配", tone: "success", rank: 2 };
    if (verdict === "mismatch") return { text: String(answer), status: "答案不符", tone: "error", rank: 0 };
    if (verdict === "review") return { text: String(answer), status: "待复核", tone: "warning", rank: 0.5 };
    return { text: diagnostic?.label || "—", status: diagnostic?.label || "失败", tone: diagnostic?.tone || "error", rank: 0 };
  }
  return { text: run.hasHTML ? "HTML 已就绪" : "已完成", status: "已完成", tone: "success", rank: 2 };
}

export function createBatchCompare(document, { resultNames, bankInfo, onSelect, openDrawer, closeDrawer, footerHost, onOpenChange } = {}) {
  const node = (tag, className = "", value) => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (value !== undefined) el.textContent = value;
    return el;
  };
  let sortMode = "default", currentMembers = [], opened = false;

  const button = node("button", "quiet batch-compare-trigger", "横向对比");
  button.type = "button";
  button.setAttribute("aria-haspopup", "dialog");
  button.hidden = true;

  const root = node("div", "batch-compare");
  const toolbar = node("div", "batch-compare-toolbar");
  const title = node("span", "batch-compare-title");
  const controls = node("span", "batch-compare-controls");
  const sortSelect = node("select", "batch-compare-sort");
  sortSelect.setAttribute("aria-label", "对比表排序");
  controls.append(sortSelect);
  toolbar.append(title, controls);
  const hint = node("p", "help batch-compare-hint", "点击任意行可关闭面板并定位到对应结果卡片。");
  const tableWrap = node("div", "batch-compare-wrap");
  const table = node("table", "batch-compare-table");
  const thead = node("thead"), headRow = node("tr");
  for (const label of ["模型 / 站点", "结果 / 候选", "首字", "总耗时", "Token", "状态"]) {
    headRow.append(node("th", "", label));
  }
  thead.append(headRow);
  const tbody = node("tbody");
  table.append(thead, tbody);
  tableWrap.append(table);
  root.append(toolbar, hint, tableWrap);

  function syncSortOptions(hasFingerprint) {
    const options = [
      ["default", "默认顺序"],
      ["status", "异常优先"],
      ["elapsed", "总耗时最短"],
      ["first", "首字最快"],
      ...(hasFingerprint ? [["probability", "概率最高"]] : []),
    ];
    const sig = options.map(o => o[0]).join(",");
    if (sortSelect.dataset.sig === sig) return;
    sortSelect.dataset.sig = sig;
    sortSelect.replaceChildren();
    for (const [value, label] of options) {
      const opt = node("option", "", label);
      opt.value = value;
      sortSelect.append(opt);
    }
    if (!options.some(o => o[0] === sortMode)) sortMode = "default";
    sortSelect.value = sortMode;
  }

  function computeSummary() {
    if (currentMembers.length < 2) return null;
    const hasFingerprint = currentMembers.some(run => run.kind === "fingerprint");
    const resolvedBank = hasFingerprint ? (typeof bankInfo === "function" ? bankInfo() : bankInfo) : null;
    const bankModels = Array.isArray(resolvedBank?.models) ? resolvedBank.models : Array.isArray(resolvedBank) ? resolvedBank : [];
    const baselines = hasFingerprint ? fingerprintBaselines(currentMembers, resolvedBank) : new Map();
    const rows = currentMembers.map((run, order) => ({
      run,
      order,
      outcome: rowOutcome(run, run.kind === "fingerprint" ? baselines.get(modelGroupKey(run, bankModels)) || null : null),
    }));
    const done = rows.filter(r => !isActive(r.run)).length;
    const abnormal = rows.filter(r => !isActive(r.run) && r.outcome.tone === "error").length;
    const driftRows = rows.filter(r => r.outcome.drift);
    const drift = driftRows.length;
    const parts = [`${rows.length} 份`, `${done} 已结束`];
    if (abnormal) parts.push(`${abnormal} 异常`);
    if (drift) {
      const uniqueBaselines = new Map();
      for (const item of driftRows) {
        const b = item.outcome.baseline;
        if (b) uniqueBaselines.set(`${b.source}:${b.prediction}`, b);
      }
      if (uniqueBaselines.size === 1) {
        const [only] = uniqueBaselines.values();
        parts.push(`${drift} 偏离${only.source === "target" ? "目标" : "多数"}(${only.prediction})`);
      } else {
        parts.push(`${drift} 候选偏离`);
      }
    }
    const summaryText = `横向对比 · ${parts.join(" · ")}`;
    button.hidden = false;
    const label = drift ? `横向对比 · ${drift} 偏离` : "横向对比";
    if (button.textContent !== label) button.textContent = label;
    if (drift) button.dataset.tone = "warning"; else delete button.dataset.tone;
    button.title = summaryText;
    button.setAttribute("aria-label", summaryText);
    return { hasFingerprint, baselines, rows, summaryText };
  }

  function renderTable(computed) {
    syncSortOptions(computed.hasFingerprint);
    const titleText = computed.summaryText.replace(/^横向对比 · /, "");
    if (title.textContent !== titleText) title.textContent = titleText;

    const sorted = [...computed.rows];
    if (sortMode === "status") sorted.sort((a, b) => a.outcome.rank - b.outcome.rank || a.order - b.order);
    else if (sortMode === "elapsed") sorted.sort((a, b) => (elapsedOf(a.run) ?? Infinity) - (elapsedOf(b.run) ?? Infinity) || a.order - b.order);
    else if (sortMode === "first") sorted.sort((a, b) => (a.run.firstContentMs ?? Infinity) - (b.run.firstContentMs ?? Infinity) || a.order - b.order);
    else if (sortMode === "probability") sorted.sort((a, b) => (b.run.fingerprint?.probability ?? -1) - (a.run.fingerprint?.probability ?? -1) || a.order - b.order);

    tbody.replaceChildren();
    for (const { run, outcome } of sorted) {
      const tr = node("tr", "batch-compare-row");
      tr.dataset.runId = run.id;
      tr.dataset.tone = outcome.tone;
      tr.setAttribute("tabindex", "0");
      const pick = () => {
        if (opened) closeDrawer?.();
        onSelect?.(run.id);
      };
      tr.addEventListener("click", pick);
      tr.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault?.();
          pick();
        }
      });
      const [name, provider] = resultNames(run, false);
      const identity = readClientIdentity(run);
      const idTag = identity !== "default" ? ` · ${clientIdentityLabel(identity)}` : "";
      const nameCell = node("td", "batch-compare-name");
      nameCell.append(node("strong", "", provider || name), node("small", "help", `${name}${idTag}`));
      const resultCell = node("td", "batch-compare-result", outcome.text);
      const firstCell = node("td", "batch-compare-num", fmtSec(run.firstContentMs));
      const elapsedCell = node("td", "batch-compare-num", fmtSec(elapsedOf(run)));
      const tokenCell = node("td", "batch-compare-num", fmtNum(totalTokens(run)));
      const statusText = outcome.status + (run.retryCount > 0 ? ` · 重试 ${run.retryCount}` : "");
      const statusCell = node("td", "batch-compare-status");
      const badge = node("span", "batch-compare-badge", statusText);
      badge.dataset.tone = outcome.tone;
      if (outcome.drift && outcome.baseline) {
        badge.title = outcome.baseline.source === "target"
          ? `与目标模型基准 ${outcome.baseline.prediction} 不一致`
          : `与同批多数候选 ${outcome.baseline.prediction} 不一致`;
      }
      statusCell.append(badge);
      tr.append(nameCell, resultCell, firstCell, elapsedCell, tokenCell, statusCell);
      tbody.append(tr);
    }
  }

  function open() {
    if (currentMembers.length < 2) return;
    opened = true;
    onOpenChange?.(true);
    if (openDrawer) {
      const content = openDrawer("横向对比", button, "reading", () => {
        opened = false;
        tbody.replaceChildren();
        onOpenChange?.(false);
      });
      content.append(root);
      if (footerHost) {
        const closeBtn = node("button", "", "关闭");
        closeBtn.type = "button";
        closeBtn.addEventListener("click", () => closeDrawer?.());
        footerHost().replaceChildren(closeBtn);
      }
    }
    const info = computeSummary();
    if (info) renderTable(info);
  }

  button.addEventListener("click", () => open());
  sortSelect.addEventListener("change", () => {
    sortMode = sortSelect.value;
    if (opened) {
      const info = computeSummary();
      if (info) renderTable(info);
    }
  });

  return {
    button,
    root,
    open,
    isOpen: () => opened,
    update(members) {
      currentMembers = Array.isArray(members) ? [...members] : [];
      if (currentMembers.length < 2) {
        button.hidden = true;
        delete button.dataset.tone;
        if (opened) {
          if (closeDrawer) closeDrawer();
          else {
            opened = false;
            tbody.replaceChildren();
            onOpenChange?.(false);
          }
        }
        return;
      }
      const info = computeSummary();
      if (opened && info) renderTable(info);
    },
    getSort: () => sortMode,
  };
}
