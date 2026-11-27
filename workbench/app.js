const $ = (id) => document.getElementById(id);
const status = {
  queued: ['queued', '排队中'], claimed: ['running', '运行中'], unknown: ['issue', '状态待确认'],
  done: ['done', '已完成'], nothing: ['done', '无事可做'], failed: ['issue', '失败'], cancelled: ['issue', '已停止'],
};
const pageSize = 5;
let snapshot;
let active;
let page = 0;
let olderRuns = [];
let cursor;
let showRules = false;
let refreshing = false;
let reportRequest = 0;
let detailKey;
let tracked;
let submittedTask;

function element(tag, text, className) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function timestamp(value, timeOnly = false) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: snapshot?.timezone || undefined, hour12: false, hour: '2-digit', minute: '2-digit',
    ...(timeOnly ? { second: '2-digit' } : { month: '2-digit', day: '2-digit' }),
  }).format(new Date(value));
}

function runStatus(run) {
  if (run.autoStop) return ['issue', '已停止自动续跑'];
  if (run.blocked && run.state === 'queued') return ['queued', '等待放行'];
  if (run.stopping) return ['running', '停止中'];
  if (run.state === 'queued' && run.attempts) return ['queued', '待重试'];
  return status[run.state] ?? ['issue', run.state];
}

function agentName(id) {
  return snapshot.agents.find((agent) => agent.id === id)?.name ?? id;
}

function taskEvent(run) {
  return run.events?.find((event) => /^(workbench\.(codex|antigravity)|displaydj\.(bugfix(-review)?|rebound-log))$/.test(event.type));
}

function taskTitle(run) { return taskEvent(run)?.summary || run.rule; }

function putDetailRow(list, name, value, className) {
  list.append(element('dt', name), element('dd', value, className));
}

function filteredRuns() {
  const query = $('search').value.trim().toLowerCase();
  const filter = $('filter').value;
  const runs = new Map([...olderRuns, ...snapshot.runs].map((run) => [run.id, run]));
  return [...runs.values()].sort((a, b) => b.id - a.id).filter((run) =>
    (filter === 'all' || filter === runStatus(run)[0]) &&
    `${taskTitle(run)} ${run.rule} ${agentName(run.agent)} ${run.id} ${run.summary ?? ''}`.toLowerCase().includes(query));
}

function renderRuns() {
  const runs = filteredRuns();
  page = Math.min(page, Math.max(0, Math.ceil(runs.length / pageSize) - 1));
  const start = page * pageSize;
  const visible = runs.slice(start, start + pageSize);
  if (!visible.some((run) => run.id === active)) active = visible[0]?.id;
  const selected = visible.find((run) => run.id === active);
  const focused = document.activeElement?.dataset.run;

  $('run-list').replaceChildren(...visible.map((run) => {
    const button = element('button', undefined, 'run');
    const [category, name] = runStatus(run);
    button.type = 'button';
    button.dataset.run = run.id;
    button.setAttribute('aria-pressed', String(run.id === active));
    const arrow = element('span', '›', 'chevron');
    arrow.setAttribute('aria-hidden', 'true');
    button.append(element('span', taskTitle(run), 'task'), element('span', agentName(run.agent), 'worker'),
      element('span', name, `state ${category}`), element('span', timestamp(run.finishedAt || run.createdAt), 'time'), arrow);
    button.onclick = (event) => {
      active = run.id;
      renderRuns();
      if (event.detail && matchMedia('(max-width: 760px)').matches) $('detail').scrollIntoView({ block: 'start' });
    };
    return button;
  }));
  if (!visible.length) $('run-list').append(element('p', '当前筛选没有运行记录。', 'empty'));
  if (focused) $('run-list').querySelector(`[data-run="${Number(focused)}"]`)?.focus({ preventScroll: true });
  $('pager').hidden = runs.length <= pageSize && !cursor;
  $('page-info').textContent = visible.length ? `${start + 1}–${start + visible.length} / ${runs.length}` : '0 条记录';
  $('previous').disabled = page === 0;
  $('next').disabled = start + pageSize >= runs.length && !cursor;
  $('next').textContent = start + pageSize >= runs.length && cursor ? '加载更早记录' : '下一页';
  renderDetail(selected);
}

async function addResult(run, region) {
  if (!['done', 'nothing'].includes(run.state)) return;
  const request = reportRequest;
  try {
    const response = await fetch(`/api/result/${run.id}`);
    if (!response.ok) throw new Error();
    const { body } = await response.json();
    if (request !== reportRequest || !region.isConnected || !body) return;
    const panel = element('details');
    panel.append(element('summary', '查看完整结果'), element('pre', body, 'result-body'));
    region.append(panel);
  } catch {
    if (request === reportRequest && region.isConnected) region.append(element('p', '暂时读不到正文。', 'muted'));
  }
}

function renderDetail(run) {
  const key = JSON.stringify(run);
  if (key === detailKey) return;
  detailKey = key;
  reportRequest += 1;
  const detail = $('detail');
  if (!run) {
    detail.replaceChildren(element('p', '选择一轮查看结果', 'empty'));
    return;
  }
  const heading = element('h2', `第 ${run.id} 轮 · ${taskTitle(run)}`);
  const meta = element('dl', undefined, 'detail-meta');
  putDetailRow(meta, 'Agent', agentName(run.agent));
  const [category, state] = runStatus(run);
  putDetailRow(meta, '状态', state, `state ${category}`);
  if (run.autoStop) {
    const { reason, remainingStarts, remainingMs, resumeCondition } = run.autoStop;
    putDetailRow(meta, '停跑原因', reason);
    putDetailRow(meta, '剩余预算', `${remainingStarts} 次启动，${(remainingMs / 60000).toFixed(1)} 分钟`);
    putDetailRow(meta, '续跑条件', resumeCondition);
  }
  if (run.blocked) putDetailRow(meta, '等待原因', run.blocked);
  putDetailRow(meta, '时间', timestamp(run.finishedAt || run.createdAt));
  if (run.state === 'queued' && run.attempts) putDetailRow(meta, '下次重试', timestamp(run.notBefore));
  const body = element('div', undefined, 'detail-body');
  const summary = (run.summary || '').replace(/^(?:full|lite)-[a-f0-9]{32}：/, '');
  body.append(element('p', run.error || summary || '这轮还没有结果。', 'detail-text'));
  detail.replaceChildren(heading, meta, body);
  addResult(run, body);
}

function renderRules() {
  const recent = new Set(snapshot.runs.slice(0, 13).map((run) => run.rule));
  const rules = showRules ? snapshot.lines : snapshot.lines.filter((rule) => recent.has(rule.name));
  $('toggle-rules').hidden = rules.length === snapshot.lines.length && !showRules;
  $('toggle-rules').textContent = showRules ? '收起' : '查看全部规则';
  $('toggle-rules').setAttribute('aria-expanded', String(showRules));
  $('rule-list').replaceChildren(...rules.map((rule) => {
    const row = element('div', undefined, 'rule');
    let trigger = rule.source === 'collaboration' ? '上一轮交接后触发' : `事件 ${rule.types?.join('、') ?? '—'}`;
    if (rule.next) trigger = `下次 ${timestamp(rule.next)}`;
    if (rule.paused) trigger = '已暂停';
    row.append(element('strong', rule.name), element('span', trigger, 'muted'));
    return row;
  }));
}

function renderOverview() {
  const choices = snapshot.dispatchAgents;
  $('new-task').disabled = !choices.length;
  $('new-task').title = choices.length ? '' : '在规则中配置 workbench.codex 或 workbench.antigravity 后可以派单';
  $('connection').textContent = '本机在线';
  $('connection').className = 'connection online';
  $('synced').textContent = `最近同步 ${timestamp(snapshot.now, true)}`;
  $('running').textContent = snapshot.totals.running;
  $('queued').textContent = snapshot.totals.queued;
  $('waiting').textContent = snapshot.cards.length;
  $('done').textContent = snapshot.totals.doneToday;
  $('agent-list').replaceChildren(...snapshot.agents.map((agent) => {
    const row = element('div', undefined, 'agent-row');
    row.append(element('span', undefined, agent.online ? 'agent-dot online' : 'agent-dot'),
      element('span', agent.name), element('span', agent.online ? '在线' : '离线', 'muted'));
    return row;
  }));
  $('decisions').hidden = snapshot.cards.length === 0;
  $('decision-list').replaceChildren(...snapshot.cards.map((card) => {
    const row = element('div', undefined, 'decision');
    row.append(element('strong', `#${card.id} ${card.title}`), element('p', card.text));
    if (card.options?.length) {
      const choices = element('ol');
      choices.append(...card.options.map((option) => element('li', option)));
      row.append(choices);
    }
    const command = `agent-autoloop answer ${card.id}${card.options?.length ? ' <选项序号>' : ''}`;
    const code = element('code', command, 'command-code');
    code.title = '点击复制终端命令';
    code.onclick = () => {
      navigator.clipboard?.writeText(command).then(() => {
        const orig = code.textContent;
        code.textContent = '已复制！';
        setTimeout(() => { code.textContent = orig; }, 1500);
      });
    };
    row.append(code);
    return row;
  }));
  renderMatters();
  renderConnections();
  renderRules();
  renderRuns();
  renderTracked();
}

function renderMatters() {
  const matters = snapshot.matters ?? [];
  const names = { ready: '待调度', resolved: '已验收结案', waiting_evidence: '等待新证据', running: '处理中', ready_for_review: '待复核',
    needs_attention: '已停止，需处理', awaiting_verification: '待验收', budget_exhausted: '累计预算已用完' };
  $('matters').hidden = matters.length === 0;
  $('matter-list').replaceChildren(...matters.map((matter) => {
    const item = element('article', undefined, 'matter');
    const heading = element('div', undefined, 'matter-heading');
    const exhausted = matter.spent.starts >= matter.budget.maxStarts || matter.spent.ms >= matter.budget.maxMs;
    const displayDJ = matter.id === 'displaydj-touchbar';
    const stage = displayDJ && matter.status === 'waiting_evidence' ? '等待真实回弹日志' : (names[matter.status] ?? matter.status);
    heading.append(element('h3', matter.title), element('span', `${stage}${exhausted && matter.status !== 'running' ? ' · 预算已用完' : ''}`, 'state queued'));
    const meta = element('dl', undefined, 'matter-meta');
    putDetailRow(meta, '目标', matter.goal);
    putDetailRow(meta, '当前结论', matter.summary);
    putDetailRow(meta, '续跑条件', matter.wakeCondition);
    putDetailRow(meta, '剩余额度', `${Math.max(0, matter.budget.maxStarts - matter.spent.starts)} 次模型启动，${(Math.max(0, matter.budget.maxMs - matter.spent.ms) / 60000).toFixed(1)} 分钟；每次最多 ${matter.budget.perRunMs / 60000} 分钟`);
    putDetailRow(meta, '累计消耗', `${matter.spent.starts} 次模型启动（含重试）；已报告 ${((matter.spent.input ?? 0) + (matter.spent.output ?? 0)).toLocaleString()} Token，其中缓存输入 ${(matter.spent.cached ?? 0).toLocaleString()}`);
    putDetailRow(meta, '统计范围', `${matter.spent.missingUsage} 次缺少完整 Token，${matter.spent.missingCost} 次未报告费用`);
    putDetailRow(meta, '已登记证据', displayDJ ? `${matter.evidenceKeys.length} 份真实回弹日志；正常基线不计入` : `${matter.evidenceKeys.length} 份`);
    if (matter.lastDecision) putDetailRow(meta, '最近调度', matter.lastDecision.reason);
    item.append(heading, meta);
    return item;
  }));
}

async function getState(before) {
  const response = await fetch(before ? `/api/state?before=${before}` : '/api/state', { signal: AbortSignal.timeout(6000) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function showError(error) {
  $('connection').textContent = '连接失败';
  $('connection').className = 'connection offline';
  $('connection-error').textContent = `${error.message || '无法读取运行状态。'} 可用「刷新」重试。`;
  $('connection-error').hidden = false;
  if (!snapshot) $('run-list').replaceChildren(element('p', '运行记录暂不可用。', 'empty'));
}

async function refresh() {
  if (refreshing) return refreshing;
  $('refresh').disabled = true;
  refreshing = (async () => {
    try {
      snapshot = await getState();
      if (!olderRuns.length) cursor = snapshot.nextBefore;
      $('connection-error').hidden = true;
      renderOverview();
      try {
        const topoRes = await fetch('/api/topology');
        if (topoRes.ok) {
          const topoData = await topoRes.json();
          const container = $('topology-container');
          if (container && topoData.svg) {
            container.innerHTML = topoData.svg;
          }
        }
      } catch {}
    } catch (error) {
      showError(error);
    } finally {
      $('refresh').disabled = false;
      refreshing = false;
    }
  })();
  return refreshing;
}


function dispatchMessage(message, error = false) {
  const area = $('dispatch-status');
  area.hidden = false;
  area.className = error ? 'dispatch-error' : '';
  area.replaceChildren(element('span', message));
  return area;
}

function renderTracked() {
  if (!tracked) return;
  const run = snapshot.runs.find((item) => item.id === tracked.run);
  if (!run) return;
  const [, state] = runStatus(run);
  const area = dispatchMessage(`${tracked.title} · ${state} · #${run.id} `);
  const button = element('button', '查看详情', 'quiet');
  button.type = 'button';
  button.onclick = () => focusRun(run.id);
  area.append(button);
}

function focusRun(id) {
  active = id;
  $('search').value = '';
  $('filter').value = 'all';
  page = Math.max(0, Math.floor(filteredRuns().findIndex((run) => run.id === id) / pageSize));
  renderRuns();
  const detail = $('detail');
  detail.tabIndex = -1;
  detail.focus();
  detail.scrollIntoView({ block: 'nearest' });
}

async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

async function showDispatch(result, title) {
  tracked = { run: result.run, title };
  dispatchMessage(`${title} · ${result.existing ? '已有任务在处理' : '已派出'} · #${result.run}`);
  if (refreshing) await refreshing;
  await refresh();
  if (snapshot?.runs.some((run) => run.id === result.run)) focusRun(result.run);
}

const dialog = $('task-dialog');
$('new-task').onclick = () => {
  $('task-agent').replaceChildren(...snapshot.dispatchAgents.map(({ name, id }) => {
    const option = element('option', name);
    option.value = id;
    return option;
  }));
  $('task-error').hidden = true;
  dialog.showModal();
};
dialog.oninput = () => { $('task-error').hidden = true; };
$('close-task').onclick = () => dialog.close();
dialog.oncancel = (event) => { if ($('submit-task').disabled) event.preventDefault(); };
$('task-form').onsubmit = async (event) => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(event.currentTarget));
  fields.title = fields.title.trim();
  fields.prompt = fields.prompt.trim();
  if (!fields.title || !fields.prompt) {
    $('task-error').textContent = '请填写任务名称和内容。';
    $('task-error').hidden = false;
    return;
  }
  if ([...fields.title].length > 80 || [...fields.prompt].length > 4000) {
    $('task-error').textContent = '任务名称上限 80 字，任务内容上限 4000 字。';
    $('task-error').hidden = false;
    return;
  }
  const signature = JSON.stringify(fields);
  if (submittedTask?.signature !== signature) submittedTask = { signature, id: crypto.randomUUID() };
  const submit = $('submit-task');
  submit.disabled = true;
  $('close-task').disabled = true;
  $('task-error').hidden = true;
  try {
    const result = await post('/api/tasks', { ...fields, id: submittedTask.id });
    event.target.reset();
    dialog.close();
    submittedTask = undefined;
    await showDispatch(result, fields.title.trim());
  } catch (error) {
    $('task-error').textContent = error.message;
    $('task-error').hidden = false;
  } finally {
    submit.disabled = false;
    $('close-task').disabled = false;
  }
};
$('refresh').onclick = refresh;
function resetFilters() { if (snapshot) { page = 0; renderRuns(); } }
$('search').oninput = resetFilters;
$('filter').onchange = resetFilters;
$('previous').onclick = () => { page -= 1; renderRuns(); };
$('next').onclick = async () => {
  if ((page + 1) * pageSize >= filteredRuns().length && cursor) {
    $('next').disabled = true;
    try {
      const older = await getState(cursor);
      olderRuns.push(...older.runs);
      cursor = older.nextBefore;
    } catch (error) {
      showError(error);
      $('next').disabled = false;
      return;
    }
  }
  page += 1;
  renderRuns();
};
$('toggle-rules').onclick = () => { showRules = !showRules; renderRules(); };
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 10_000);

const limitLabels = { perMinute: '每分钟次数', maxQueued: '待处理轮次上限', perDay: '24 小时启动次数', maxActive: '同时执行上限', perRunMinutes: '每轮最长分钟' };
let connectionSignature;
let controlBusy = false;
function renderConnections(force = false) {
  const list = $('connection-list');
  if (!force && (controlBusy || list.contains(document.activeElement) || list.querySelector('[data-dirty]'))) return;
  const kind = $('connection-kind').value;
  const items = (snapshot.connections ?? []).filter(c => c.kind === kind || (kind === 'global' && c.kind === 'pool'));
  const signature = JSON.stringify(items);
  if (!force && connectionSignature === signature) return;
  connectionSignature = signature;
  list.replaceChildren(...items.map(c => {
    const form = element('form', undefined, 'connection-item');
    const heading = element('div', undefined, 'connection-heading');
    const title = c.kind === 'global' ? '全部 Agent' : c.kind === 'pool' ? `共享额度 · ${c.name}` : c.label || c.name;
    const toggle = element('input');
    toggle.type = 'checkbox'; toggle.name = 'enabled'; toggle.checked = c.enabled;
    const label = element('label', undefined, 'connection-switch');
    label.append(toggle, element('span', '启用'));
    heading.append(element('strong', title), label);
    const limits = element('div', undefined, 'connection-limits');
    const keys = c.kind === 'source' ? ['perMinute', 'maxQueued'] : c.kind === 'channel' ? ['perMinute'] : ['perMinute', 'perDay', 'maxActive', 'perRunMinutes'];
    for (const key of keys) {
      const field = element('label', limitLabels[key]);
      const input = element('input');
      input.type = 'number'; input.name = key; input.min = '1'; input.step = '1'; input.placeholder = '不限'; input.value = c[key] ?? '';
      field.append(input); limits.append(field);
    }
    if (c.kind === 'agent') {
      const field = element('label', '共享额度池');
      const select = element('select'); select.name = 'pool';
      const none = element('option', '不共享'); none.value = ''; select.append(none);
      for (const pool of (snapshot.connections ?? []).filter(p => p.kind === 'pool')) {
        const option = element('option', pool.name); option.value = pool.name; select.append(option);
      }
      select.value = c.pool || ''; field.append(select); limits.append(field);
    }
    const info = element('p', `${c.name}${c.plugin ? ` · ${c.plugin}` : ''}${c.rules?.length ? ` · ${c.rules.join('、')}` : ''}`, 'muted connection-info');
    const save = element('button', '保存设置'); save.type = 'submit';
    const cancel = element('button', '放弃修改', 'quiet'); cancel.type = 'button'; cancel.hidden = true;
    cancel.onclick = () => { form.removeAttribute('data-dirty'); renderConnections(true); };
    const actions = element('div', undefined, 'connection-actions'); actions.append(save, cancel);
    const usage = element('span', `当前窗口：${Date.now() < (c.minuteAt ?? 0) + 60000 ? c.minuteCount ?? 0 : 0} 次／分钟${['agent', 'pool', 'global'].includes(c.kind) ? `，${Date.now() < (c.dayAt ?? 0) + 86400000 ? c.dayCount ?? 0 : 0} 次／24 小时` : ''}`, 'muted');
    actions.prepend(usage);
    form.append(heading, info, limits, actions);
    form.oninput = () => { form.dataset.dirty = 'true'; cancel.hidden = false; };
    form.onsubmit = async event => {
      event.preventDefault();
      const data = new FormData(form);
      const body = { enabled: toggle.checked };
      for (const key of keys) body[key] = data.get(key) === '' ? null : Number(data.get(key));
      if (c.kind === 'agent') body.pool = data.get('pool') || null;
      controlBusy = true; save.disabled = true; cancel.disabled = true;
      const area = $('control-status'); area.hidden = false; area.textContent = `正在保存 ${title}…`;
      try {
        await post(`/api/connections/${c.kind}/${encodeURIComponent(c.name)}`, body);
        form.removeAttribute('data-dirty');
        if (refreshing) await refreshing;
        await refresh();
        area.textContent = `${title} 已${body.enabled ? '启用' : '停用'}，流量设置已保存。`;
      } catch (error) { area.textContent = error.message; }
      finally { controlBusy = false; save.disabled = false; cancel.disabled = false; }
    };
    return form;
  }));
  if (!items.length) list.append(element('p', '暂无已接入的连接。', 'empty'));
}
$('connection-kind').onchange = () => { connectionSignature = undefined; renderConnections(true); };
