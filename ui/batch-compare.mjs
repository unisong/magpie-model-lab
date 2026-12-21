import { failureInfo } from "../lib/diagnostics.mjs";
import { readGrade } from "../lib/suites.mjs";
import { clientIdentityLabel, readClientIdentity } from "../lib/client-identity.mjs";

const isActive = run => ["queued", "running"].includes(run?.status);
const fmtSec = ms => ms == null || !Number.isFinite(ms) ? "—" : `${(ms / 1000).toFixed(1)}s`;
const fmtNum = value => value == null || !Number.isFinite(Number(value)) ? "—" : Number(value).toLocaleString("zh-CN");
const totalTokens = run => run?.tokens?.total ?? run?.usage?.total_tokens ?? null;
const elapsedOf = run => isActive(run) && run.startedAt ? Math.max(0, Date.now() - Date.parse(run.startedAt)) : run?.elapsedMs ?? null;

function majorityPrediction(members) {
  const counts = new Map();
  for (const run of members) {
    if (run.kind !== "fingerprint" || isActive(run)) continue;
    const pred = run.fingerprint?.prediction;
    if (!pred) continue;
    counts.set(pred, (counts.get(pred) || 0) + 1);
  }
  let best = "", bestCount = 0, tied = false;
  for (const [pred, count] of counts) {
    if (count > bestCount) { best = pred; bestCount = count; tied = false; }
    else if (count === bestCount) { tied = true; }
  }
  return bestCount >= 2 && !tied ? best : "";
}

function rowOutcome(run, majority) {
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
    const drift = Boolean(majority && info.prediction && info.prediction !== majority);
    return {
      text: `${pred}${prob}`,
      status: drift ? "候选偏离" : info.decision === "partial" ? "部分结果" : "已完成",
      tone: drift ? "warning" : "success",
      rank: drift ? 0.5 : 2,
      drift,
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

export function createBatchCompare(document, { resultNames, onSelect, openDrawer, closeDrawer, footerHost, onOpenChange } = {}) {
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
    const majority = hasFingerprint ? majorityPrediction(currentMembers) : "";
    const rows = currentMembers.map((run, order) => ({ run, order, outcome: rowOutcome(run, majority) }));
    const done = rows.filter(r => !isActive(r.run)).length;
    const abnormal = rows.filter(r => !isActive(r.run) && r.outcome.tone === "error").length;
    const drift = rows.filter(r => r.outcome.drift).length;
    const parts = [`${rows.length} 份`, `${done} 已结束`];
    if (abnormal) parts.push(`${abnormal} 异常`);
    if (drift) parts.push(`${drift} 偏离多数(${majority})`);
    const summaryText = `横向对比 · ${parts.join(" · ")}`;
    button.hidden = false;
    const label = drift ? `横向对比 · ${drift} 偏离` : "横向对比";
    if (button.textContent !== label) button.textContent = label;
    if (drift) button.dataset.tone = "warning"; else delete button.dataset.tone;
    button.title = summaryText;
    button.setAttribute("aria-label", summaryText);
    return { hasFingerprint, majority, rows, summaryText };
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
