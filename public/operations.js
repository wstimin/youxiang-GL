'use strict';

async function loadOperations(name) {
  const section = document.getElementById(name);
  if (name === 'logs') {
    const form = section.querySelector('form');
    const show = async page => {
      const filters = new URLSearchParams(new FormData(form));
      const { rows, pagination } = await api(`/api/admin/lists/audit?${filters}&page=${page}&pageSize=25`);
      section.querySelector('.table-wrap').innerHTML = table(['时间','操作者','操作','对象','详情'],rows.map(row =>
        `<tr><td>${formatDate(row.created_at)}</td><td>${escapeHtml(auditActorLabel(row.actor))}</td><td>${escapeHtml(auditActionLabel(row.action))}</td><td>${escapeHtml(row.target)}</td><td>${escapeHtml(auditDetailLabel(row.detail))}</td></tr>`));
      labelTable(section);
      section.querySelector('.admin-pagination').innerHTML = `<button class="btn btn-secondary" ${pagination.page <= 1 ? 'disabled' : ''} data-page="${pagination.page-1}">上一页</button>第 ${pagination.page} / ${pagination.totalPages} 页，共 ${pagination.total} 条<button class="btn btn-secondary" ${pagination.page >= pagination.totalPages ? 'disabled' : ''} data-page="${pagination.page+1}">下一页</button>`;
    };
    section.querySelector('form').onsubmit = event => {
      event.preventDefault();
      show(1).catch(error => toastMessage(error.message));
    };
    section.onclick = event => {
      const page = event.target.dataset.page;
      if (page) show(Number(page)).catch(error => toastMessage(error.message));
    };
    return show(1);
  }
  const config = await api('/api/admin/system');
  section.innerHTML = `<div class="section-head"><div><h2>系统设置</h2><p>当前版本 v${escapeHtml(config.version)} · ${escapeHtml(config.revision?.slice(0, 10) || '本地构建')}</p></div></div>
    <div class="card"><div class="card-header"><h3>收信与前台设置</h3></div>
      <form class="form-grid ops-panel">
        <label class="field">母邮箱轮询间隔（秒）<input type="number" name="poll" min="5" max="300" required value="${config.poll}"></label>
        <label class="field">前台单邮箱刷新间隔（秒）<input type="number" name="refresh" min="15" max="300" required value="${config.refresh}"><small class="muted">可设置 15～300 秒，默认 15 秒。</small></label>
        <label class="field">邮件保留天数<input type="number" name="retention" min="1" max="30" required value="${config.retention}"></label>
        <label class="field">邮箱购买地址（可选）<input type="url" name="purchaseUrl" maxlength="2048" placeholder="https://shop.example.com" value="${escapeHtml(config.purchaseUrl)}">
          <small class="muted">填写后前台显示「邮箱购买」，清空并保存即可隐藏。</small></label>
        <p class="muted">保留期从收件时间起算，1 天为 24 小时。保存后立即应用于历史邮件，超期记录将从系统中删除，不影响原邮箱。</p>
        <button class="btn btn-primary">保存设置</button>
      </form></div>
    <div class="card"><div class="card-header"><h3>系统更新</h3><button type="button" class="btn btn-secondary">检查更新</button></div>
      <div class="ops-panel"><div id="release-status"></div>
      <div id="maintenance" aria-live="polite"></div></div></div>`;
  renderMaintenance(config);
  section.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api('/api/admin/system', {method:'PATCH',body:JSON.stringify({poll:Number(form.get('poll')),refresh:Number(form.get('refresh')),retention:Number(form.get('retention')),purchaseUrl:form.get('purchaseUrl')})});
      await loadState();
      toastMessage('设置已保存');
    } catch (error) { toastMessage(error.message); }
  };
  section.querySelector('.card-header button').onclick = checkForUpdates;
}

const taskNames = {backup:'立即备份',verify:'备份并演练恢复',upgrade:'安装更新',rollback:'回退镜像'};
const taskStates = {queued:'已排队',running:'执行中',failed:'失败',completed:'已完成',rolled_back:'已回退',maintenance:'需人工恢复'};

let watchedJob = null;
let promptedVersion = '';

function isPending(job) {
  return job?.status === 'queued' || job?.status === 'running';
}

function updateApproval(config) {
  const { executor, jobs, release_version, version } = config;
  if (jobs[0]?.status === 'maintenance') return '上次维护需要人工恢复，请先核实主机状态。';
  if (isPending(jobs[0])) return '已有维护任务正在执行，请等待该任务结束。';
  if (!executor) return '主机维护执行服务未连接，当前仅可检查版本。';
  if (!config.available || config.check_error || executor.from !== version || executor.version !== release_version) {
    return executor.automatic ? '正在自动检查版本和镜像兼容性。' : '安装更新前需由主机管理员核准版本和镜像摘要。';
  }
  return '';
}

function updateDialog() {
  openModal('系统更新', '<div class="update-dialog" role="status" aria-live="polite"></div>');
  return modalRoot.querySelector('.update-dialog');
}

function showUpdate(dialog, title, text, { body = '', action, label, dismiss = '关闭' } = {}) {
  if (!dialog?.isConnected) return;
  dialog.innerHTML = `<h3>${escapeHtml(title)}</h3><p>${escapeHtml(text)}</p>${body}
    <div class="form-actions"><button type="button" class="btn btn-secondary">${dismiss}</button>
      ${action ? `<button type="button" class="btn btn-primary">${label}</button>` : ''}</div>`;
  dialog.querySelector('.btn-secondary').onclick = closeModal;
  if (action) dialog.querySelector('.btn-primary').onclick = action;
}

function showProgress(dialog, title, text, percent, dismiss = '后台运行') {
  if (!dialog?.isConnected) return;
  if (!dialog.querySelector('progress')) {
    showUpdate(dialog, title, '', {dismiss, body:
      '<div class="update-meter"><progress max="100" aria-label="阶段进度"></progress><strong></strong></div>'});
  }
  const bar = dialog.querySelector('progress');
  dialog.querySelector('h3').textContent = title;
  dialog.querySelector('p').textContent = text;
  dialog.querySelector('.btn-secondary').textContent = dismiss;
  bar.value = percent;
  dialog.querySelector('.update-meter strong').textContent = percent + '%';
}

function showRelease(dialog, config) {
  const { version, release_version, release_note, check_error, jobs } = config;
  if (isPending(jobs[0]) && jobs[0].operation === 'upgrade') {
    followMaintenance(jobs[0], dialog);
    return;
  }
  if (check_error) {
    showUpdate(dialog, '检查更新失败', check_error, { label:'重新检查', action:checkForUpdates });
    return;
  }
  if (!config.available) {
    showUpdate(dialog, '已是最新版本', '当前运行 v' + version + '，没有更高的稳定版本。');
    return;
  }
  const reason = updateApproval(config);
  const body = `${release_note ? `<pre>${escapeHtml(release_note)}</pre>` : ''}
    <p class="update-note">${escapeHtml(reason || '系统会自动备份并验证数据。更新期间服务会短暂中断，完成后页面自动刷新。')}</p>`;
  showUpdate(dialog, '发现新版本 v' + release_version, '当前版本 v' + version, {
    body, dismiss: reason ? '关闭' : '稍后再说', label:'立即更新',
    action: reason ? null : async () => {
      showProgress(dialog, '正在更新至 v' + release_version, '正在提交更新任务…', 0);
      try {
        await submitMaintenance('upgrade', release_version, dialog);
      } catch (error) {
        showUpdate(dialog, '未能确认更新任务', error.message, { label:'重新检查', action:checkForUpdates });
      }
    }
  });
}

async function checkForUpdates() {
  const dialog = updateDialog();
  if (watchedJob?.operation === 'upgrade') {
    watchedJob.dialog = dialog;
    showProgress(dialog, '正在更新至 v' + watchedJob.target, watchedJob.text, watchedJob.percent);
    return;
  }
  showProgress(dialog, '正在检查更新', '正在获取最新稳定版本和发布说明…', 10, '关闭');
  try {
    await api('/api/admin/system/check', { method:'POST', signal:AbortSignal.timeout(15000) });
    if (dialog.isConnected) await prepareRelease(dialog, await api('/api/admin/system', {signal:AbortSignal.timeout(12000)}));
  } catch (error) {
    showUpdate(dialog, '检查更新失败', error.message, { label:'重新检查', action:checkForUpdates });
  }
}

// The host checks the published image on its own timer. Poll its status without
// restarting the release check or enabling an unapproved installation.
async function prepareRelease(dialog, config) {
  const deadline = Date.now() + 90000;
  while (dialog.isConnected) {
    renderMaintenance(config);
    const {jobs, executor, check_error, available, version, release_version} = config;
    const checking = check_error === '正在检查';
    const waiting = available && !check_error && executor?.automatic &&
      (executor.from !== version || executor.version !== release_version);
    if ((!checking && !waiting) || isPending(jobs[0]) || jobs[0]?.status === 'maintenance') {
      return showRelease(dialog, config);
    }
    if (Date.now() >= deadline) {
      showUpdate(dialog, '检查更新超时', '请检查维护服务和服务器到 GitHub、镜像仓库的网络连接。', {label:'重新检查', action:checkForUpdates});
      return;
    }
    showProgress(dialog, '正在检查更新', checking ? '正在获取最新稳定版本…' : '正在确认 v' + release_version + ' 的镜像与系统兼容性…', checking ? 10 : 60, '关闭');
    await new Promise(resolve => setTimeout(resolve, 2500));
    if (!dialog.isConnected) return;
    try {
      config = await api('/api/admin/system', {signal:AbortSignal.timeout(12000)});
    } catch (error) {
      showUpdate(dialog, '检查更新失败', error.message, {label:'重新检查', action:checkForUpdates});
      return;
    }
  }
}

async function submitMaintenance(operation, target, dialog) {
  const { id } = await api('/api/admin/maintenance', { method:'POST', body:JSON.stringify({ operation, target }) });
  const job = { id, operation, target, status:'queued', step:'等待主机开始执行' };
  document.querySelectorAll('#maintenance [data-op]').forEach(button => { button.disabled = true; });
  followMaintenance(job, dialog);
}

// Existing installations report these step names from the host maintenance script.
const upgradeStages = new Map([
  ['预检版本、空间与任务', 10],
  ['备份数据库与配置', 20],
  ['在临时数据库演练恢复', 35],
  ['核对镜像摘要及平台', 50],
  ['切换网页和收信服务', 70],
  ['验证版本、数据库、心跳与同步进度', 85]
]);

function followMaintenance(job, dialog) {
  const upgrade = job.operation === 'upgrade';
  const watch = watchedJob?.id === job.id ? watchedJob : {
    id:job.id, operation:job.operation, target:job.target, percent:5
  };
  if (dialog) watch.dialog = dialog;
  function progress(current, text) {
    if (current) {
      const value = current.status === 'completed' ? 95 : upgradeStages.get(current.step);
      watch.percent = Math.max(watch.percent, value || 0);
    }
    watch.text = text || current.step || taskStates[current.status];
    showProgress(watch.dialog, '正在更新至 v' + job.target, watch.text, watch.percent);
  }
  if (upgrade) progress(job);
  if (watchedJob === watch) return;
  watchedJob = watch;

  async function poll() {
    if (watchedJob !== watch) return;
    let config;
    try {
      config = await api('/api/admin/system', { signal:AbortSignal.timeout(12000) });
    } catch {
      if (watchedJob !== watch) return;
      if (upgrade) progress(null, '暂时无法连接服务，正在重试…');
      setTimeout(poll, 4000);
      return;
    }
    if (watchedJob !== watch) return;
    renderMaintenance(config);
    const current = config.jobs.find(item => String(item.id) === String(job.id) &&
      item.operation === job.operation && item.target === job.target);
    if (isPending(current)) {
      if (upgrade) progress(current);
      setTimeout(poll, 3000);
      return;
    }
    if (upgrade && current?.status === 'completed') {
      if (config.version !== job.target) {
        progress(current, '等待新版本服务就绪…');
        setTimeout(poll, 3000);
        return;
      }
      watch.percent = 100;
      watch.text = '已运行 v' + job.target + '，正在刷新页面…';
      showProgress(watch.dialog, '更新成功', watch.text, watch.percent, '关闭');
      if (!watch.dialog?.isConnected) toastMessage('更新成功，正在刷新页面');
      setTimeout(() => location.reload(), 900);
      return;
    }
    watchedJob = null;
    if (!upgrade) return;
    const reason = current?.step || '无法确认更新结果，请检查维护记录。';
    if (watch.dialog?.isConnected) showUpdate(watch.dialog, '更新' + (taskStates[current?.status] || '状态未知'), reason);
    else toastMessage(reason);
  }
  setTimeout(poll, 1000);
}

function renderNotices(data) {
  const summary = document.querySelector('#ops-summary');
  const alerts = [];
  if (data.metrics.errors) alerts.push(['mailboxes',data.metrics.errors+' 个母邮箱异常']);
  if (data.metrics.source_errors) alerts.push(['api-provider',data.metrics.source_errors+' 个接入来源异常']);
  if (data.update) alerts.push(['system','发现新版本 v'+data.update]);
  if (data.maintenance) alerts.push(['system',taskNames[data.maintenance.operation]+' · '+taskStates[data.maintenance.status]]);
  summary.innerHTML = alerts.map(([name,label]) => `<button class="btn btn-secondary" data-open="${name}">${escapeHtml(label)}</button>`).join('');
  if (data.update && data.update !== promptedVersion && state.activeSection === 'overview' &&
      !document.hidden && !modalRoot.children.length && !isPending(data.maintenance)) {
    promptedVersion = data.update;
    api('/api/admin/system').then(config => {
      if (config.available && !config.check_error && state.activeSection === 'overview' && !modalRoot.children.length) {
        return prepareRelease(updateDialog(), config);
      }
    }).catch(() => {});
  }
  summary.onclick = event => {
    const section = event.target.dataset.open;
    if (!section) return;
    activateAdminSection(section,{errors:true});
    if (section==='mailboxes') {
      document.querySelector('#account-search').value='';
      const filter=document.querySelector('#account-status-filter');
      filter.value='error';
      filter.dispatchEvent(new Event('change'));
    }
  };
}

function renderMaintenance(config) {
  const panel = document.querySelector('#maintenance');
  if (!panel || state.activeSection !== 'system') return;
  const {executor,jobs,available,release_version} = config;
  const mode = {linux:'Linux 一键安装','1panel':'1Panel 本地应用',baota:'宝塔 Docker 编排'}[config.installMode] || 'Docker Compose';
  const status = config.check_error || (available ? `可用版本 v${release_version}` : config.checked_at ? '未发现更高的稳定版本' : '尚未检查');
  document.querySelector('#release-status').innerHTML = `<strong>${escapeHtml(status)}</strong><p class="muted">上次检查 ${formatDate(config.checked_at)}</p>
    ${config.release_note ? `<pre class="api-help">${escapeHtml(config.release_note)}</pre>` : ''}`;
  const active = jobs[0]?.status;
  const pending = isPending(jobs[0]);
  const approved = !updateApproval(config);
  const targets = {backup:'',verify:'',upgrade:approved ? release_version : null,rollback:executor?.rollback};
  const disabled = pending || active==='maintenance' || !executor;
  panel.innerHTML = `<p>${mode} · ${executor?.automatic ? '稳定版通道' : executor ? '手动批准通道' : '未连接'}</p><p>${!executor ? (pending ? '等待主机回报进度，服务切换期间可能暂时断开。' : '主机维护执行服务未连接，当前仅可检查版本。') : approved ?
    `主机已批准 v${escapeHtml(release_version)} · ${escapeHtml(executor.platform)} · 提交 ${escapeHtml(executor.revision?.slice(0,10))}<br><code>${escapeHtml(executor.digest)}</code>` :
    executor.automatic ? (available ? updateApproval(config) : '维护服务在线，检测到新版本后将自动核对镜像。') : '执行服务在线。安装更新前需由主机管理员核准版本和镜像摘要。'}</p>
    <div class="head-actions">${Object.entries(taskNames).map(([op,label]) =>
      `<button type="button" data-op="${op}" class="btn btn-secondary" ${disabled || targets[op]==null ? 'disabled' : ''}>${label}${targets[op] ? ' v'+escapeHtml(targets[op]) : ''}</button>`).join('')}</div>
    ${jobs.map(job => `<div class="task-record"><strong>#${job.id} ${taskNames[job.operation]} ${escapeHtml(job.target)} · ${taskStates[job.status]}</strong>
      <small>${formatDate(job.updated_at)}</small><div>${escapeHtml(job.step)}</div>
      ${job.details?.backup ? `<small>${escapeHtml(job.details.backup)} ${job.details.verified ? ' · 恢复演练通过' : ''}</small>` : ''}</div>`).join('')}`;
  panel.onclick = async event => {
    const op = event.target.dataset.op;
    if (!op || disabled) return;
    if (op === 'upgrade') return showRelease(updateDialog(), config);
    const target = targets[op];
    const impact = target ? `至 v${target}？切换时会短暂中断服务，失败时可能需要人工恢复。` : '？恢复演练只使用临时数据库。';
    if (!confirm(`确认${taskNames[op]}${impact}`)) return;
    event.target.disabled=true;
    try {
      await submitMaintenance(op, target);
      toastMessage('维护任务已提交');
    } catch (error) { event.target.disabled=false; toastMessage(error.message); }
  };
  if (pending && !watchedJob) followMaintenance(jobs[0]);
}

function openReconciliation() {
  const options = state.data.accountOptions.map(row=>`<option value="${row.id}">${escapeHtml(row.email)}</option>`).join('');
  openModal('邮件对账',`<form class="integration-form">
    <label class="field">母邮箱<select name="accountId" required>${options}</select></label>
    <label class="field">最近天数<input name="days" type="number" min="1" max="${state.data.mailRetentionDays}" value="${state.data.mailRetentionDays}" required></label>
    <p class="muted">先按文件夹核对 UID，确认补收时会重新核对。仅本地存在的邮件会保留。</p>
    <button class="btn btn-primary">开始核查</button>
    </form><div id="batch-history" aria-live="polite"></div>`);
  const form = modalRoot.querySelector('form');
  const history = modalRoot.querySelector('#batch-history');
  const statuses = {queued:'等待扫描',scanning:'正在扫描',ready:'待确认',requested:'等待补收',applying:'正在补收',completed:'补收完成',failed:'失败',undone:'已撤回'};
  const path = '/api/admin/reconciliation';
  let timer;
  async function refresh() {
    clearTimeout(timer);
    if (!history.isConnected) return;
    try {
      const {batches} = await api(path);
      history.innerHTML = batches.map(({id,email,status,days,report,created_at})=>`<div class="task-record">
        <strong>#${id} ${escapeHtml(email)} · ${statuses[status]}</strong><small>${formatDate(created_at)} · ${days} 天</small>
        ${(report.folders || []).map(f=>`<div>${escapeHtml(f.folder)} · 服务器 ${f.scanned}，缺少 ${f.missing}，仅本地 ${f.localOnly}
          ${report.baseline ? `<br>新增 ${f.added}，去重 ${f.duplicates}，未匹配 ${f.unmatched}，跳过 ${f.skipped}` : ''}</div>`).join('')}
        ${report.error ? `<p>${escapeHtml(report.error)}</p>` : ''}
        ${status==='ready' ? `<button class="btn btn-primary" data-action="${id}/apply">确认补收</button>` :
        ['completed','failed'].includes(status) ? `<button class="btn btn-secondary" data-action="${id}/undo">撤回本批归属</button>` :
        status==='undone' ? `已解除 ${report.detached} 封邮件的归属` : ''}</div>`).join('') || '<p>暂无对账记录</p>';
      if (batches.some(b=>['queued','scanning','requested','applying'].includes(b.status))) timer=setTimeout(refresh,4000);
    } catch (error) { toastMessage(error.message); }
  }
  async function submit(action, body) {
    try {
      await api(path+action,{method:'POST',body:JSON.stringify(body)});
      await refresh();
    } catch (error) { toastMessage(error.message); }
  }
  form.onsubmit = event => {
    event.preventDefault();
    submit('',{accountId:form.elements.accountId.value,days:Number(form.elements.days.value)});
  };
  history.onclick = event => {
    const action=event.target.dataset.action;
    if (action && (!action.endsWith('undo') || confirm('只撤回该批新增邮件的归属，已人工核实的邮件不受影响。确认撤回？'))) submit('/'+action,{});
  };
  refresh();
}

function bindBulk(table, key, rows) {
  const container = table.closest('.management-card');
  const controls = container.querySelector('.bulk-controls');
  controls.hidden = true;
  if (!rows.length) {
    if (key === 'aliases') bindAliasSelection(table,rows);
    return;
  }
  const header = table.querySelector('th');
  header.insertAdjacentHTML('afterbegin', '<input type="checkbox" aria-label="选择本页全部"> ');
  const all = header.querySelector('input');
  const boxes = Array.from(table.querySelectorAll('tbody tr'), (row, i) => {
    const cell = row.cells[0];
    const address = rows[i].address || rows[i].email;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = rows[i].id;
    box.setAttribute('aria-label', '选择 ' + address);
    if (key === 'accounts') {
      const copy = document.createElement('button');
      copy.className = 'address-copy';
      copy.textContent = '复制';
      copy.onclick = () => navigator.clipboard.writeText(address).then(() => toastMessage('已复制邮箱地址'));
      cell.querySelector('strong')?.after(copy);
    }
    cell.querySelector('.table-primary').prepend(box);
    return box;
  });
  const selection = () => key === 'aliases' ? [...selectedAliases.keys()].map(Number)
    : boxes.filter(box => box.checked).map(box => Number(box.value));
  if (key === 'aliases') bindAliasSelection(table,rows);
  else table.onchange = event => {
    if (event.target === all) boxes.forEach(box => { box.checked = all.checked; });
    const count = selection().length;
    controls.hidden = !count;
    all.checked = count === boxes.length;
    all.indeterminate = count > 0 && !all.checked;
    controls.querySelector('span').textContent = `已选 ${count} 项`;
  };
  controls.onclick = async event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-clear-selection')) return clearAliasSelection();
    if (button.hasAttribute('data-revoke-links')) return changeCodeLinks(aliasRows('selected'),button,'revoke');
    if (button.hasAttribute('data-rotate-links')) return changeCodeLinks(aliasRows('selected'),button,'rotate');
    if (button.dataset.distribute) return editDistribution(aliasRows('selected'),button.dataset.distribute === 'no');
    const ids = selection();
    const enabled = button.dataset.enabled === 'true';
    if (!confirm(`确认${enabled ? '启用' : '停用'}选中的 ${ids.length} 个${key === 'aliases' ? '子邮箱' : '母邮箱'}？`)) return;
    try {
      const result = await api('/api/admin/bulk/' + key, { method:'POST',body:JSON.stringify({ids,enabled}) });
      if (key === 'aliases') clearAliasSelection();
      await loadState();
      toastMessage(`已更新 ${result.count} 项` + (result.missing.length ? `，未找到编号 ${result.missing.join('、')}` : ''));
    } catch (error) { toastMessage(error.message); }
  };
}

async function reviewUnmatched(row) {
  const { recipients } = await api('/api/admin/unmatched/' + row.id);
  const account = state.data.accountOptions.find(item => String(item.id) === String(row.mail_account_id));
  openModal('核实收件地址', `<form class="integration-form"><p>${escapeHtml(account?.email)} · ${escapeHtml(row.subject)}</p>
    <div class="api-help">${escapeHtml(recipients || row.recipient_headers || '未保留收件地址，请先核实原信')}</div>
    <label class="field">同一母邮箱下的子邮箱地址<input type="email" name="address" required></label>
    <p class="danger-text">确认后该子邮箱的授权用户将能读取此邮件，请先核实原始收件人。</p>
    <button class="btn btn-primary">确认归属</button></form>`);
  modalRoot.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    const address = new FormData(event.currentTarget).get('address');
    if (!confirm('确认将这封邮件分配给 ' + address + '？')) return;
    try {
      await api(`/api/admin/unmatched/${row.id}/assign`,{method:'POST',body:JSON.stringify({address})});
      closeModal();
      await loadState();
      toastMessage('已更新归属');
    } catch (error) { toastMessage(error.message); }
  };
}

async function inspectHistory(before = '') {
  const params = new URLSearchParams({ before, account: inbox.accountId });
  const report = await api('/api/admin/mail-review?' + params);
  const records = report.flags.map(row => `<p>邮件 #${row.id} · 子邮箱 #${row.aliasId} · ${formatDate(row.receivedAt)}<br>
    ${escapeHtml(row.reason)} <button class="btn btn-secondary" data-review="${row.id}">核对详情</button></p>`).join('');
  openModal('收件归属核查', `<p>本页核查 ${report.scanned} 封，${report.flags.length} 封需确认。旧邮件可能缺少转发头，请核对原信，系统不会自动改绑。</p>
    ${records}${report.next ? '<button class="btn btn-secondary" data-next>继续核查</button>' : '<p class="muted">已到最后一页</p>'}`);
  const next = modalRoot.querySelector('[data-next]');
  if (next) next.onclick = () => inspectHistory(report.next).catch(error => toastMessage(error.message));
  modalRoot.querySelectorAll('[data-review]').forEach((button, i) => button.onclick = async () => {
    const { id, aliasId } = report.flags[i];
    try {
      const { message } = await api('/api/admin/messages/' + id);
      openModal('邮件 #' + id, `<p>当前归属 · ${escapeHtml(message.mailbox)}</p><p>留存收件人 · ${escapeHtml(message.recipients || '未知')}</p>
        <p>${escapeHtml(message.subject)}</p><div class="form-actions">
        <button class="btn btn-secondary" data-return>返回</button>
        <button class="btn btn-danger" data-isolate>隔离邮件</button></div>`);
      const back = () => inspectHistory(before).catch(error => toastMessage(error.message));
      modalRoot.querySelector('[data-return]').onclick = back;
      modalRoot.querySelector('[data-isolate]').onclick = async () => {
        if (!confirm('确认撤销这封邮件的公开访问并移到未匹配邮件？')) return;
        try {
          await api('/api/admin/messages/' + id + '/quarantine', { method:'POST',body:JSON.stringify({aliasId}) });
          await loadState();
          await back();
        } catch (error) { toastMessage(error.message); }
      };
    } catch (error) { toastMessage(error.message); }
  });
}

async function openAliasBatch() {
  const initial=[...selectedAliases.keys()];
  const data=await api('/api/admin/integrations/query');
  const aliases=await loadGrantDirectory(data);
  openModal('批量管理子邮箱',`<form class="key-editor">
    <div class="grant-sections">
      <div data-picker></div>
      <label class="field">操作<select name="task"><option value="expiry">修改子邮箱查询密钥有效期</option><option value="enable">启用子邮箱</option><option value="disable">停用子邮箱</option></select></label>
      <div data-expiry></div>
      <small class="muted">只修改选中的子邮箱，保留原查询密钥。API 密钥的授权范围和期限不变。</small>
    </div>
    <div class="grant-footer"><span role="alert" class="danger-text"></span><button class="btn btn-primary">确认操作</button></div>
  </form>`);
  const form=modalRoot.querySelector('form');
  form.closest('.modal').classList.add('grant-modal');
  const selected=mailboxPicker(form.querySelector('[data-picker]'),aliases,{initial,accounts:data.accounts,links:grantIndex(data.keys,aliases)});
  const term=form.querySelector('[data-expiry]'),expiry=mountExpiry(term);
  const task=form.elements.task;
  task.onchange=()=>{
    term.hidden=task.value!=='expiry';
    term.querySelector('input').disabled=term.hidden || expiry.read().unit==='never';
  };
  form.onsubmit=async event=>{
    event.preventDefault();
    const error=form.querySelector('[role=alert]');
    if(!selected.size) return error.textContent='请先选择子邮箱';
    if(!term.hidden && expiry.preview()==='期限无效') return error.textContent='请检查有效期';
    const change=term.hidden ? {enabled:task.value==='enable'} : {expiry:expiry.read()};
    if(!confirm(`对 ${selected.size} 个子邮箱执行「${task.selectedOptions[0].text}」${term.hidden?'':'，预计到期时间 '+expiry.preview()}？`)) return;
    const submit=form.querySelector('.grant-footer button');
    submit.disabled=true;
    try {
      const result=await api('/api/admin/bulk/aliases',{method:'POST',body:JSON.stringify({ids:[...selected].map(Number),...change})});
      if(form.isConnected) closeModal();
      clearAliasSelection();
      toastMessage(`已更新 ${result.count} 个子邮箱`+(result.missing.length?`，${result.missing.length} 个已不存在`:''));
      await loadState();
    } catch(e) { error.textContent=e.message; submit.disabled=false; }
  };
}
