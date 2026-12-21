import { scheduledTime, historyTime } from '../lib/history-groups.mjs';
import { readRunTarget, targetLabel } from '../lib/targets.mjs';
import { readGrade } from '../lib/suites.mjs';

export function renderDailyHistory(group, container, { node, text, button, modelLabel, active, timeZone, mount }) {
  const identity = run => { try { const target = readRunTarget(run); return target.account.mode === 'pinned' ? target.targetKey : run.model; } catch { return run.model; } };
  const targetIds = [...new Set(group.runs.map(identity))];
  const title = run => modelLabel({ id: run.model, name: run.modelName, provider: run.provider, providerName: run.providerName }, false) + (targetLabel(run) ? ' · ' + targetLabel(run) : '');
  const when = at => historyTime(at, timeZone);
  const heading = run => {
    const root = node('div', 'card-model'), name = node('h3', '', title(run)), provider = node('p', 'card-provider', run.providerName || run.provider);
    name.title = `${title(run)}\n${run.model}`; provider.title = provider.textContent;
    root.append(name, provider); return root;
  };
  if (group.kind === 'pelican') {
    const gallery = node('div', 'animation-gallery history-animation-gallery'), rows = new Map();
    const navigation = node('div', 'gallery-navigation'), navigationButtons = node('div', 'segments');
    navigationButtons.setAttribute('role', 'group'); navigationButtons.setAttribute('aria-label', '历史动画时段');
    const move = oldest => {
      for (const { lane } of rows.values()) lane.scrollLeft = oldest ? Math.max(0, lane.scrollWidth - lane.clientWidth) : 0;
      updateNavigation();
    };
    const newer = button('最新', () => move(false)), older = button('最早', () => move(true));
    newer.title = '直接跳到本组最新结果'; older.title = '直接跳到本组最早结果';
    function updateNavigation() {
      const lanes = [...rows.values()].map(row => row.lane);
      newer.disabled = !lanes.some(lane => lane.scrollLeft > 1);
      older.disabled = !lanes.some(lane => lane.scrollWidth - lane.clientWidth - lane.scrollLeft > 1);
    }
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateNavigation);
    navigationButtons.append(newer, older);
    navigation.append(node('span', 'help', '每个模型一行 · 最新在左，最早在右'), navigationButtons);
    for (const model of targetIds) {
      const run = group.runs.find(record => identity(record) === model), row = node('section', 'animation-row history-animation-row'), lane = node('div', 'animation-lane history-animation-lane'), names = heading(run);
      names.classList.add('animation-model'); row.setAttribute('aria-label', `${title(run)} 的每日动画长廊`);
      lane.setAttribute('tabindex', '0'); lane.setAttribute('role', 'region'); lane.setAttribute('aria-label', `${title(run)} 的动画时段`);
      lane.addEventListener('scroll', updateNavigation, { passive: true }); sizes?.observe(lane);
      row.append(names, lane); gallery.append(row);
      rows.set(model, { lane, slots: new Map() });
    }
    function update(current) {
      const targets = new Map();
      for (const [model, { lane, slots }] of rows) {
        const records = current.runs.filter(run => identity(run) === model), ids = new Set(records.map(run => run.id));
        for (const [id, { cell }] of slots) if (!ids.has(id)) { cell.remove(); slots.delete(id); }
        for (const [index, run] of records.entries()) {
          let slot = slots.get(run.id);
          if (!slot) {
            const cell = node('div', 'animation-slot history-animation-slot'), body = node('div', 'animation-slot-body');
            const time = node('div', 'animation-time'); cell.append(time, body); slot = { cell, body, time }; slots.set(run.id, slot);
          }
          text(slot.time, when(scheduledTime(run)));
          if (lane.children[index] !== slot.cell) lane.insertBefore(slot.cell, lane.children[index] || null);
          targets.set(run.id, slot.body);
        }
      }
      mount([...targets.keys()], targets); updateNavigation();
    }
    function revealRun(id) {
      for (const { lane, slots } of rows.values()) {
        const slot = slots.get(id); if (!slot) continue;
        lane.scrollLeft = Math.max(0, lane.scrollLeft + slot.cell.getBoundingClientRect().left - lane.getBoundingClientRect().left - 8);
        updateNavigation(); return;
      }
    }
    container.append(navigation, gallery); update(group); return { update, revealRun, dispose: () => sizes?.disconnect() };
  }

  const isFingerprint = group.kind === 'fingerprint';
  const fpPrediction = run => run?.fingerprint?.prediction || run?.analysis?.results?.[0]?.display_name || run?.analysis?.results?.[0]?.model || '';
  const fpMismatch = run => Boolean(run?.fingerprint?.mismatch || run?.routing?.verification === 'mismatch');
  function primaryFpCandidate(records) {
    const counts = new Map();
    for (const run of records) {
      if (run?.status !== 'completed' || fpMismatch(run)) continue;
      const name = fpPrediction(run);
      if (name) counts.set(name, (counts.get(name) || 0) + 1);
    }
    let best = '', bestCount = 0;
    for (const [name, count] of counts) if (count > bestCount) { best = name; bestCount = count; }
    return best;
  }
  const summaries = node('div', 'favorite-candy-grid history-daily-candy-grid'), summaryRecords = [];
  const selection = node('section', 'history-time-selection'), note = node('p', 'help'), results = node('div', 'results-grid');
  selection.append(note, results); selection.hidden = true;
  let selected = null, byModel = new Map();
  function selectTime(model, at) {
    selected = selected?.model === model && selected.at === at ? null : { model, at };
    renderSelection();
  }
  function renderSelection() {
    const records = selected ? byModel.get(selected.model)?.get(selected.at) || [] : [];
    if (!records.length) selected = null;
    for (const { model, controls } of summaryRecords) for (const [at, control] of controls) control.setAttribute('aria-pressed', String(model === selected?.model && at === selected.at));
    selection.hidden = !records.length; text(note, records.length ? `${title(records[0])} · ${when(selected.at)} · ${records.length} 份结果` : '');
    mount(records.map(run => run.id), new Map(records.map(run => [run.id, results])));
  }
  for (const model of targetIds) {
    const run = group.runs.find(record => identity(record) === model), card = node('article', 'favorite-candy-card history-candy-summary'), metric = node('div', 'candy-metric');
    const ratio = node('strong', 'candy-ratio'), summary = node('span', 'help'), exceptions = node('p', 'exception-summary'), bars = node('div', 'candy-bars');
    metric.append(node('span', 'metric-caption', isFingerprint ? '最常匹配候选' : '答案命中率'), ratio, summary); card.append(heading(run), metric, exceptions, bars);
    bars.setAttribute('role', 'group'); bars.setAttribute('aria-label', `${title(run)} 的 ${group.date} ${isFingerprint ? '指纹' : '糖果'}结果`);
    summaries.append(card); summaryRecords.push({ model, name: title(run), bars, controls: new Map(), ratio, summary, exceptions });
  }
  const legend = node('p', 'status-legend history-slot-legend');
  for (const [label, type] of isFingerprint ? [['候选一致', 'match'], ['候选变动 / 路由不符', 'mismatch'], ['失败 / 中断', 'failure'], ['无结果', 'pending']] : [['答案匹配', 'match'], ['答案不匹配', 'mismatch'], ['失败 / 中断', 'failure'], ['无结果', 'pending']]) { const item = node('span'); item.append(node('i', `legend-${type}`), node('span', '', label)); legend.append(item); }
  legend.append(node('span', '', '点击时段查看该模型，再次点击收起'));
  container.append(summaries, legend, selection);
  function update(current) {
    byModel = new Map([...new Set(current.runs.map(identity))].map(model => [model, new Map()]));
    for (const run of current.runs) {
      const times = byModel.get(identity(run)), at = scheduledTime(run);
      if (!times.has(at)) times.set(at, []);
      times.get(at).push(run);
    }
    const clockTimes = new Map(current.times.map(at => [when(at), at]));
    // Older runs have no full schedule snapshot. Use B's hourly layout only for unambiguous clock hours.
    const hourly = current.times.length > 12 && clockTimes.size === current.times.length && [...clockTimes.keys()].every(label => label.endsWith(':00'));
    const slots = hourly ? Array.from({ length: 24 }, (_, hour) => {
      const label = `${String(hour).padStart(2, '0')}:00`;
      return [clockTimes.get(label), label];
    }) : current.times.map(at => [at, when(at)]);
    const keys = new Set(slots.map(([at, label]) => at || label));
    for (const { model, name, bars, controls, ratio, summary, exceptions } of summaryRecords) {
      const times = byModel.get(model) || new Map();
      const records = [...times.values()].flat();
      const validFp = isFingerprint ? records.filter(run => run.status === 'completed' && !fpMismatch(run) && fpPrediction(run)) : [];
      const primary = isFingerprint ? primaryFpCandidate(validFp) : '';
      for (const [key, control] of controls) if (!keys.has(key)) { control.remove(); controls.delete(key); }
      for (const [index, [at, clock]] of slots.entries()) {
        const key = at || clock;
        let control = controls.get(key);
        if (!control) {
          control = button('', () => { if (!control.disabled) selectTime(model, at); }, 'candy-bar');
          if (at) control.dataset.at = at;
          controls.set(key, control);
          control.append(node('span', 'candy-slot'));
          control.addEventListener('keydown', event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault(); const choices = [...bars.children].filter(item => !item.disabled), index = choices.indexOf(control);
            choices[event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1 : Math.max(0, Math.min(choices.length - 1, index + (event.key === 'ArrowRight' ? 1 : -1)))]?.focus({ preventScroll: true });
          });
        }
        const attempts = times.get(at) || [], run = attempts.find(record => record.status === 'completed') || attempts[0];
        let verdict, label;
        if (isFingerprint) {
          if (!run) { verdict = 'waiting'; label = '无结果'; }
          else if (active(run)) { verdict = run.status; label = run.status === 'running' ? '采样中' : '排队中'; }
          else if (fpMismatch(run)) { verdict = 'mismatch'; label = '路由不符'; }
          else if (run.status === 'completed') {
            const pred = fpPrediction(run);
            if (!pred) { verdict = 'review'; label = '未识别候选'; }
            else {
              const pct = Number.isFinite(run.fingerprint?.probability) ? ` (${Math.round(run.fingerprint.probability * 100)}%)` : '';
              const changed = Boolean(primary && pred !== primary);
              verdict = changed ? 'mismatch' : 'match';
              label = `${changed ? '候选变动 · ' : ''}${pred}${pct}`;
            }
          } else if (run.status === 'invalid') { verdict = 'review'; label = '无法评分'; }
          else { verdict = 'incomplete'; label = ({ error: '检测失败', cancelled: '已取消', interrupted: '已中断', truncated: '已截断' })[run.status] || '未完成'; }
        } else {
          verdict = !run ? 'waiting' : active(run) ? run.status : run.status === 'completed' ? readGrade(run)?.verdict || 'review' : 'incomplete';
          label = ({ match: '答案匹配', mismatch: '答案不匹配', review: '待复核', running: '测试中', queued: '排队中' })[verdict]
            || (run ? ({ error: '请求失败', cancelled: '已取消', interrupted: '已中断', truncated: '已截断' })[run.status] || '未完成' : '无结果');
        }
        control.disabled = !run; control.dataset.verdict = verdict; control.title = `${name} · ${clock} · ${label}`; control.setAttribute('aria-label', control.title);
        if (bars.children[index] !== control) bars.insertBefore(control, bars.children[index] || null);
      }
      if (isFingerprint) {
        const hasRouteMismatch = records.some(fpMismatch), distinct = new Set(validFp.map(fpPrediction)).size;
        ratio.className = 'candy-ratio' + (primary || hasRouteMismatch ? ' candy-progress-label' : '');
        text(ratio, primary ? primary : hasRouteMismatch ? '路由不符' : '—'); ratio.title = ratio.textContent;
        text(summary, validFp.length ? (distinct > 1 ? `检出 ${distinct} 种候选 · ${validFp.filter(run => fpPrediction(run) === primary).length}/${validFp.length} 次为首选` : `${validFp.length} / ${validFp.length} 次候选一致${hasRouteMismatch ? ' · 含路由不符' : ''}`) : hasRouteMismatch ? '实际路由与目标不一致' : '0 次有效采样');
        text(exceptions, `检测失败 ${records.filter(run => run.status === 'error' || run.status === 'invalid').length} · 中断 ${records.filter(run => run.status === 'interrupted').length}`);
      } else {
        const match = records.filter(run => run.status === 'completed' && readGrade(run)?.verdict === 'match').length, mismatch = records.filter(run => run.status === 'completed' && readGrade(run)?.verdict === 'mismatch').length;
        text(ratio, match + mismatch ? `${Math.round(match / (match + mismatch) * 100)}%` : '—'); text(summary, `${match} / ${match + mismatch} 个可判定结果`);
        text(exceptions, `请求失败 ${records.filter(run => run.status === 'error').length} · 中断 ${records.filter(run => run.status === 'interrupted').length}`);
      }
    }
    renderSelection();
  }
  update(group);
  function revealRun(id) {
    for (const [model, times] of byModel) for (const [at, records] of times) if (records.some(run => run.id === id)) {
      selected = { model, at }; renderSelection(); return;
    }
  }
  return { update, revealRun };
}
