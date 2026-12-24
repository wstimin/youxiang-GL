'use strict';

const inboxWorkspace = document.querySelector('#inbox-workspace');
const mailForm = document.querySelector('#mail-query-form');
const mailTokenInput = document.querySelector('#mail-token');
const mailErrorBox = document.querySelector('#mail-query-error');
const mailPlaceholder = document.querySelector('#mail-placeholder');
const mailResultsPane = document.querySelector('.mail-results-pane');
const mailListPane = document.querySelector('#mail-list-pane');
const mailView = document.querySelector('#mail-view');
const mailSearchScope = document.querySelector('#mail-search-scope');
const mailSearchInput = document.querySelector('#mail-search');
const clearMailSearchButton = document.querySelector('#clear-mail-search');
const mailListStatus = document.querySelector('#mail-list-status');
const mailMessageList = document.querySelector('#mail-message-list');
const mailListEmpty = document.querySelector('#mail-list-empty');
const mailLoadMoreButton = document.querySelector('#mail-load-more');
const mailLoadSentinel = document.querySelector('#mail-load-sentinel');
const mailDetail = document.querySelector('#mail-detail');
const countdown = document.querySelector('#refresh-countdown');
const mailConnection = document.querySelector('#mail-connection');
const currentMailbox = document.querySelector('#current-mailbox');
const currentAddress = document.querySelector('#current-address');
const newMailBanner = document.querySelector('#new-mail-banner');
const mailboxAddress = document.querySelector('#mailbox-address');
const mailboxState = document.querySelector('#mailbox-state');
const mailboxHealthDot = document.querySelector('#mailbox-health-dot');
const mailboxHealthLabel = document.querySelector('#mailbox-health-label');
const mailboxLastSync = document.querySelector('#mailbox-last-sync');
const mailLastRefresh = document.querySelector('#mail-last-refresh');
const batchView = document.querySelector('#batch-view');
const batchInboxView = document.querySelector('#batch-inbox-view');
const mailBatchForm = document.querySelector('#mail-batch-form');
const mailBatchTokensInput = document.querySelector('#mail-batch-tokens');
const mailBatchCount = document.querySelector('#mail-batch-count');
const mailBatchErrorBox = document.querySelector('#mail-batch-error');
const mailBatchPlaceholder = document.querySelector('#mail-batch-placeholder');
const mailBatchToolbar = document.querySelector('#mail-batch-toolbar');
const mailBatchResultBox = document.querySelector('#mail-batch-result');
const batchInboxForm = document.querySelector('#batch-inbox-form');
const batchInboxTokensInput = document.querySelector('#batch-inbox-tokens');
const batchInboxCount = document.querySelector('#batch-inbox-count');
const batchInboxErrorBox = document.querySelector('#batch-inbox-error');
const batchInboxPlaceholder = document.querySelector('#batch-inbox-placeholder');
const batchInboxResultBox = document.querySelector('#batch-inbox-result');
const batchInboxSummary = document.querySelector('#batch-inbox-summary');
const batchInboxSearchInput = document.querySelector('#batch-inbox-search');
const clearBatchInboxSearchButton = document.querySelector('#clear-batch-inbox-search');
const refreshBatchInboxButton = document.querySelector('#refresh-batch-inbox');
const reimportBatchInboxButton = document.querySelector('#reimport-batch-inbox');
const batchInboxStatus = document.querySelector('#batch-inbox-status');
const batchInboxWorkspace = document.querySelector('#batch-inbox-workspace');
const batchInboxMailboxes = document.querySelector('#batch-inbox-mailboxes');
const batchInboxMessages = document.querySelector('#batch-inbox-messages');
const batchInboxSelectedMailbox = document.querySelector('#batch-inbox-selected-mailbox');
const batchInboxMessageDetail = document.querySelector('#batch-inbox-message-detail');
const batchInboxBackMailboxesButton = document.querySelector('#batch-inbox-back-mailboxes');
const batchInboxImportDialog = document.querySelector('#batch-inbox-import-dialog');
const batchInboxReimportForm = document.querySelector('#batch-inbox-reimport-form');
const batchInboxReimportTokensInput = document.querySelector('#batch-inbox-reimport-tokens');
const batchInboxReimportCount = document.querySelector('#batch-inbox-reimport-count');
const batchInboxReimportError = document.querySelector('#batch-inbox-reimport-error');
const closeBatchInboxImportButton = document.querySelector('#close-batch-inbox-import');
const cancelBatchInboxImportButton = document.querySelector('#cancel-batch-inbox-import');
const totpView = document.querySelector('#totp-view');
const totpForm = document.querySelector('#totp-query-form');
const totpSaveDialog = document.querySelector('#totp-save-dialog');
const totpSaveForm = document.querySelector('#totp-save-form');
const totpSaveError = document.querySelector('#totp-save-error');
const totpIssuer = document.querySelector('#totp-issuer');
const totpAccount = document.querySelector('#totp-account-name');
const totpSecretInput = document.querySelector('#totp-secret');
const totpQrFileInput = document.querySelector('#totp-qr-file');
const totpQrUploadButton = document.querySelector('#totp-qr-upload');
const totpErrorBox = document.querySelector('#totp-query-error');
const totpPlaceholder = document.querySelector('#totp-placeholder');
const totpResultBox = document.querySelector('#totp-result');
const toast = document.querySelector('#toast');
const mailViewDescription = document.querySelector('#mail-view-description');
const mailFormTitle = document.querySelector('#mail-form-title');
const mailVisibleCount = document.querySelector('#mail-visible-count');
const refreshCurrentViewButton = document.querySelector('#refresh-current-view');
const changeMailboxButton = document.querySelector('#change-mailbox');
const singleCodeState = document.querySelector('#single-code-state');
const singleCodeResult = document.querySelector('#single-code-result');

const activeTotps = new Map();
function createMailState(filter) {
  return {
    token: '',
    filter,
    keyword: '',
    searchDays: '',
    cursor: null,
    loading: false,
    error: '',
    scroll: 0,
    refreshAt: 0,
    expiresAt: 0,
    selectedId: null,
    latestId: null,
    lastRefreshAt: null,
    requestId: 0,
    resultsVisible: false,
    mailbox: null
  };
}

const mailStates = {
  code: createMailState('code'),
  all: createMailState('all')
};
let mailState = mailStates.code;

let mailRefreshTimer;
let mailRefreshInFlight = false;
let mailBatchRefreshTimer;
let activeMailBatchTokens = [];
let activeBatchKeyword = '';
let mailBatchRefreshInFlight = false;
let displayedBatch = [];
const displayCodes = tabCodeDisplay();
let codeWatch;
let codeUpdateTimer;
let activeBatchInboxTokens = [];
let batchInboxSearchTimer;
let batchInboxInFlight = false;
let batchInboxState = { results: [], keyword: '', selectedMailboxIndex: null, selectedMessageId: null, initialized: false };
let nextTotpId = 0;
let totpCountdownTimer;
let totpRefreshInFlight = false;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]);
}

function renderIcons() {
  if (globalThis.lucide?.createIcons) globalThis.lucide.createIcons();
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.remove('hidden');
  setTimeout(() => toast.classList.add('hidden'), 1800);
}

async function copyCode(code, message) {
  await navigator.clipboard.writeText(code);
  showToast(message);
}

async function request(url, body, signal = AbortSignal.timeout?.(20000)) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error || '操作失败');
    error.status = response.status;
    throw error;
  }
  if (!data) throw new Error('服务器响应异常');
  return data;
}

function formatMailDate(value, detailed = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  if (!detailed && sameDay) return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return date.toLocaleString('zh-CN', detailed
    ? { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }
    : { month: '2-digit', day: '2-digit' });
}

function formatSyncLabel(value) {
  if (!value) return '等待首次更新';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '更新时间未知';
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return '刚刚更新';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前更新`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前更新`;
  return `${Math.floor(seconds / 86400)} 天前更新`;
}

function updateMailbox(data, state = mailState) {
  const mailbox = data?.mailbox;
  if (!mailbox) return;
  if (state.filter === 'all' && state.resultsVisible) {
    // A background poll can return no new mail while older rows have expired.
    const oldest = mailbox.totalMessages === 0 ? Infinity : Date.parse(mailbox.oldestMessageAt);
    let removed = false;
    for (const row of mailMessageList.querySelectorAll('[data-message-id]')) {
      if (Number(row.dataset.received) < oldest) {
        row.remove();
        removed = true;
      }
    }
    if (state.selectedId !== null && state.selectedAt < oldest) resetMailDetail(state);
    if (removed || mailbox.totalMessages === 0) {
      state.cursor = null;
      updateMailListState(0,state);
    }
  }
  state.mailbox = mailbox;
  if (state===mailState) renderMailSessionSummary();
}

function renderMailSessionSummary() {
  const mailbox = mailState.mailbox;
  const labels = { ready:'已连接', updating:'正在同步', delayed:'同步延迟', paused:'邮箱已暂停' };
  const status = mailbox ? labels[mailbox.state] || '已连接' : '等待连接';
  const address = mailbox?.address || '授权邮箱';
  mailboxAddress.textContent = address;
  mailboxState.textContent = mailbox ? '只读访问' : '输入密钥开始查询';
  mailboxHealthLabel.textContent = status;
  mailboxLastSync.textContent = mailbox ? formatSyncLabel(mailbox.lastSyncedAt) : '尚未查询';
  mailboxHealthDot.dataset.state = mailbox?.state || '';
  inboxWorkspace.dataset.mailboxState = mailbox?.state || '';
  currentAddress.textContent = address;
  currentAddress.title = address;
  mailConnection.hidden = !mailbox;
  mailConnection.textContent = status;
}

function setRefreshLabel(state = mailState) {
  if (state.filter !== 'all') return;
  mailLastRefresh.title = state.mailbox ? '上次检查 ' + formatSyncLabel(state.mailbox.lastCheckedAt) : '';
  mailLastRefresh.textContent = state.lastRefreshAt ? formatSyncLabel(state.lastRefreshAt) : '尚未更新';
}

function remainingLabel(seconds) {
  return `剩余 ${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
}

function updateTimers() {
  const codeState = mailStates.code;
  if (codeState.previousUntil <= Date.now()) {
    singleCodeResult.querySelector('.previous-code')?.remove();
    codeState.previousUntil = codeState.previousId = undefined;
  }
  if (codeState.expiresAt) {
    const left = Math.ceil((codeState.expiresAt - Date.now()) / 1000);
    if (left <= 0) renderSingleCodeResult(null, codeState.mailbox);
    else {
      const label = singleCodeResult.querySelector('[data-expiry]');
      if (label) label.textContent = remainingLabel(left);
    }
  }
  updateBatchTimers();
  const single = inboxWorkspace.dataset.view === 'mail';
  refreshCurrentViewButton.hidden = !single && inboxWorkspace.dataset.view !== 'totp';
  refreshCurrentViewButton.disabled = single && (!mailState.resultsVisible || mailState.loading);
  countdown.hidden = !single || !mailState.resultsVisible;
  if (!countdown.hidden) {
    const seconds = Math.ceil((mailState.refreshAt-Date.now())/1000);
    countdown.textContent = mailState.loading || seconds<=0 ? '刷新中…' : `${seconds} 秒后刷新`;
  }
}

function scheduleMailRefresh(seconds = mailState.mailbox?.refreshAfterSeconds || 15, state = mailState) {
  if (state !== mailState) return;
  clearTimeout(mailRefreshTimer);
  if (state.token && state.resultsVisible && inboxWorkspace.dataset.view === 'mail' &&
      (state.filter !== 'code' || !document.hidden)) {
    const delay = state.filter === 'code' ? 15000 : Math.max(15, Math.min(300, seconds))*1000;
    state.refreshAt = Date.now()+delay;
    mailRefreshTimer = setTimeout(() => pollForNewMail(seconds, state), delay);
  }
  syncCodeWatch();
  updateTimers();
}

function queueCodeUpdate() {
  if (codeUpdateTimer) return;
  codeUpdateTimer = setTimeout(() => {
    codeUpdateTimer = null;
    if (!codeWatch) return;
    if (codeWatch.batch) {
      if (mailBatchRefreshInFlight) return queueCodeUpdate();
      refreshMailBatch();
    } else {
      if (mailState.loading || mailRefreshInFlight || mailState.searchTimer) return queueCodeUpdate();
      pollForNewMail();
    }
  }, 200);
}

function stopCodeWatch() {
  clearTimeout(codeUpdateTimer);
  codeUpdateTimer = null;
  codeWatch?.controller.abort();
  codeWatch = null;
}

async function listenForCodes(watch, tokens) {
  let retry = 1000;
  let after;
  while (watch === codeWatch) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timeout = setTimeout(abort, 28000);
    watch.controller.signal.addEventListener('abort', abort);
    try {
      const result = await request('/api/query/watch', {tokens, after}, controller.signal);
      after = result.after;
      if (watch !== codeWatch) return;
      if (result.changed) queueCodeUpdate();
      retry = 1000;
    } catch (error) {
      if (watch !== codeWatch) return;
      if (error.status === 401) { queueCodeUpdate(); return; }
      await new Promise(resolve => setTimeout(resolve, retry + Math.random() * 500));
      retry = Math.min(retry * 2, 15000);
    } finally {
      clearTimeout(timeout);
      watch.controller.signal.removeEventListener('abort', abort);
    }
  }
}

function hasBatchReceivers() {
  return displayedBatch.some(item => ['waiting','received','unavailable'].includes(item.status));
}

function syncCodeWatch() {
  const view = inboxWorkspace.dataset.view;
  const batch = view === 'batch';
  const source = batch ? ((mailBatchRefreshInFlight || hasBatchReceivers()) && activeMailBatchTokens) :
    view === 'mail' && mailState.filter === 'code' && mailState.resultsVisible ? mailState.token : null;
  if (!source || !source.length || document.hidden) return stopCodeWatch();
  if (codeWatch?.source === source) return;
  stopCodeWatch();
  codeWatch = {source,batch,controller:new AbortController()};
  const tokens = batch ? source : [source];
  // Keep connections available for normal requests on HTTP/1.1 proxies.
  const keys = [...new Set(tokens.map(value => value.match(/(?:^|--)\s*(cv_[\w-]{17,197})$/)?.[1]).filter(Boolean))];
  const size = keys.some(key => key.length > 60) ? 150 : 500;
  for (const group of splitQueryTokens(keys,size).slice(0,3)) listenForCodes(codeWatch,group);
}

document.addEventListener('visibilitychange', () => {
  updateTimers();
  if (inboxWorkspace.dataset.view === 'batch') scheduleBatchRefresh();
  else if (inboxWorkspace.dataset.view === 'mail' && mailState.filter === 'code') scheduleMailRefresh();
  if (!document.hidden && codeWatch) queueCodeUpdate();
});
window.addEventListener('pagehide', stopCodeWatch);
window.addEventListener('pageshow', event => {
  if (event.persisted) { syncCodeWatch(); queueCodeUpdate(); }
});

function mailFilters(state) {
  return {
    keyword: state.keyword,
    fullText: state.filter === 'all' && Boolean(state.keyword),
    searchDays: Number(state.searchDays) || undefined,
    status: state.filter === 'code' ? 'code' : ''
  };
}

async function pollForNewMail(refreshSeconds = 15, state = mailState) {
  if (mailRefreshInFlight || state.loading || state.searchTimer || !state.token || state !== mailState || inboxWorkspace.dataset.view !== 'mail') {
    if (state === mailState) scheduleMailRefresh(refreshSeconds, state);
    return;
  }
  mailRefreshInFlight = true;
  const token = state.token;
  const requestId = state.requestId;
  try {
    const data = await request('/api/query', {
      token,
      cursor: null,
      limit: state.filter === 'code' ? 2 : 1,
      ...mailFilters(state)
    });
    if (token !== state.token || requestId !== state.requestId) return;
    if (state.filter === 'code' && (document.hidden || state !== mailState || inboxWorkspace.dataset.view !== 'mail')) return;
    updateMailbox(data, state);
    state.error = '';
    if (mailState===state) mailErrorBox.textContent='';
    const latestMessage = data.messages?.[0] || null;
    const latestId = Number(latestMessage?.id || 0) || null;
    if (state.filter === 'code') {
      renderSingleCodeResult(latestMessage, data.mailbox, data.messages?.[1]);
      state.latestId = latestId;
      state.lastRefreshAt = new Date().toISOString();
      if (state === mailState) setRefreshLabel(state);
      renderIcons();
    } else if (latestId && latestId !== state.latestId && state === mailState) {
      newMailBanner.classList.remove('hidden');
      renderIcons();
    }
    if (state === mailState) scheduleMailRefresh(data.mailbox?.refreshAfterSeconds || refreshSeconds,state);
  } catch (error) {
    if (token === state.token && requestId === state.requestId && state === mailState) {
      if (error.status===401) {
        clearSingleMailbox();
        return reportMailError(mailState,error);
      }
      reportMailError(state,error);
      scheduleMailRefresh(refreshSeconds, state);
    }
  } finally {
    mailRefreshInFlight = false;
  }
}

function setPublicView(view) {
  mailView.classList.toggle('hidden', view !== 'mail');
  batchView.classList.toggle('hidden', view !== 'batch');
  batchInboxView.classList.toggle('hidden', view !== 'batch-inbox');
  totpView.classList.toggle('hidden', view !== 'totp');
  inboxWorkspace.dataset.view = view;
  const primaryPanel = view === 'batch' ? 'code' : view === 'batch-inbox' ? 'email' : view === 'totp' ? 'totp' : mailState.filter === 'code' ? 'code' : 'email';
  inboxWorkspace.dataset.primaryPanel = primaryPanel;
  lastPanelView[primaryPanel] = view;
  for (const button of document.querySelectorAll('.public-nav button, [data-mode-panel]')) {
    const mode = view==='batch' || view==='batch-inbox' ? 'batch' : 'single';
    const active = button.dataset.primaryPanel===primaryPanel && (!button.dataset.mode || button.dataset.mode===mode);
    button.classList.toggle('active',active);
    button.setAttribute('aria-pressed',String(active));
  }
  for (const group of document.querySelectorAll('[data-mode-group]')) group.classList.toggle('hidden',group.dataset.modeGroup!==primaryPanel);
  clearTimeout(mailBatchRefreshTimer);
  scheduleMailRefresh();
  if (view==='batch') scheduleBatchRefresh();
  if (codeWatch) queueCodeUpdate();
}

function leaveSingleView() {
  if (inboxWorkspace.dataset.view!=='mail') return;
  mailState.scroll = mailView.scrollTop;
  // Ignore an unfinished sign-in when the user changes tools.
  if (mailState.loading && !mailState.resultsVisible) {
    mailState.requestId++;
    mailState.loading=false;
    mailState.token='';
  }
}

function selectAccessMail(filter = 'all') {
  const next = mailStates[filter];
  const previous = mailState;
  const same = next === previous && inboxWorkspace.dataset.view === 'mail';
  if (same && inboxWorkspace.dataset.primaryPanel) return;
  leaveSingleView();
  mailState = next;
  const reuse = !next.token && previous.resultsVisible && previous.token && previous.mailbox;
  if (reuse) {
    next.token = previous.token;
    next.mailbox = previous.mailbox;
    next.resultsVisible = true;
  }
  mailErrorBox.textContent = next.error;
  mailSearchInput.value = next.keyword;
  mailSearchScope.value = next.searchDays;
  clearMailSearchButton.classList.toggle('hidden', !next.keyword);
  mailTokenInput.required = !next.token;
  setPublicView('mail');
  updateMailFilterUi();
  mailView.scrollTop = next.scroll;
  if (reuse) {
    loadMessages({reset:true,state:next}).catch(error=>reportMailError(next,error));
  }
}

function reportMailError(state,error) {
  state.error = error.message;
  if (state === mailState) mailErrorBox.textContent = state.error;
  if (state.filter==='code' && state.resultsVisible) renderSingleCodeResult(null,state.mailbox);
}

function updateMailFilterUi() {
  const codeOnly = mailState.filter === 'code';
  const title = codeOnly ? '验证码' : '邮箱';
  mailFormTitle.textContent = codeOnly ? '单个验证码接收' : '单个邮箱查询';
  mailViewDescription.textContent = codeOnly ? '输入查询密钥，接收该邮箱最新的有效验证码。' : '输入查询密钥后，查看发件人、主题、时间和邮件内容。';
  mailView.querySelector('.public-tool-head h1').textContent = title;
  mailView.setAttribute('aria-label',title);
  mailSearchScope.hidden = codeOnly;
  mailSearchInput.placeholder = codeOnly ? '验证码 / code / OTP' : '搜索发件人、主题或正文';
  mailPlaceholder.querySelector('.public-placeholder-icon').textContent = codeOnly ? '🔢' : '📬';
  mailPlaceholder.querySelector('strong').textContent = codeOnly ? '等待接收验证码' : '邮箱结果显示在这里';
  mailPlaceholder.querySelector('span:last-child').textContent = codeOnly ? '输入查询密钥后，最新有效验证码会显示在这里。' : '输入查询密钥后，即可查看收件箱。';
  for (const button of mailForm.querySelectorAll('[data-mail-filter]')) {
    button.classList.toggle('active',button.dataset.mailFilter===mailState.filter);
    button.type = button.dataset.mailFilter===mailState.filter ? 'submit' : 'button';
    button.disabled = mailState.loading;
  }
  setMailResultsVisible(mailState.resultsVisible);
  renderMailSessionSummary();
  setRefreshLabel();
}

function setMailResultsVisible(visible) {
  const codeOnly = mailState.filter === 'code';
  mailView.classList.toggle('has-results', visible);
  currentMailbox.hidden = !visible;
  mailPlaceholder.classList.toggle('hidden', visible);
  singleCodeResult.classList.toggle('hidden', !visible || !codeOnly);
  mailListPane.classList.toggle('hidden', !visible || codeOnly);
  mailDetail.classList.toggle('hidden', !visible || codeOnly);
  mailResultsPane.classList.toggle('single-mail-workspace', visible && !codeOnly);
  updateTimers();
}

function resetMailDetail(state = mailStates.all) {
  state.selectedId = null;
  state.selectedAt = null;
  mailResultsPane.classList.remove('show-detail');
  mailDetail.classList.remove('mobile-visible');
  mailDetail.innerHTML = '<div class="public-detail-empty"><span class="public-detail-empty-icon public-symbol-icon" aria-hidden="true">📨</span><strong>选择一封邮件</strong><span>点击左侧邮件后，在这里查看邮件内容。</span></div>';
  renderIcons();
}

function renderMessageItem(message) {
  return `<button class="public-message-item" type="button" data-message-id="${message.id}" data-received="${Date.parse(message.receivedAt)}">
    <span class="public-message-row"><span class="public-sender"><span class="public-sender-avatar">${escapeHtml(String(message.sender || '?').trim().charAt(0).toUpperCase() || '?')}</span><strong>${escapeHtml(message.sender || '未知发件人')}</strong></span><time datetime="${escapeHtml(message.receivedAt)}">${escapeHtml(formatMailDate(message.receivedAt))}</time></span>
    <span class="public-message-copy"><span class="public-message-subject">${escapeHtml(message.subject || '无主题')}</span><span class="public-message-preview">${escapeHtml(message.bodyPreview || '这封邮件没有可显示的内容。')}</span></span>
    <i data-lucide="chevron-right" class="public-message-arrow"></i>
  </button>`;
}

function previousCodeDetails(previous) {
  if (!previous) return '';
  return `<details class="previous-code"><summary>上一条 · ${escapeHtml(formatMailDate(previous.receivedAt,true))}</summary>
    <span>${escapeHtml(previous.code)}</span> · ${escapeHtml(previous.sender || '未知发件人')}</details>`;
}

function renderSingleCodeResult(message, mailbox, previous) {
  [message, previous] = displayCodes([message, previous], 'single');
  if (!message) previous = null;
  const received = Boolean(message);
  const state = mailStates.code;
  if (state.displayedId === (message?.id ?? null) && state.previousId === previous?.id) return;
  state.previousId = previous?.id;
  state.previousUntil = previous?.displayUntil;
  state.displayedId = message?.id ?? null;
  state.expiresAt = message?.displayUntil || 0;
  singleCodeState.className = `batch-inbox-state ${received ? 'ready' : 'empty'}`;
  singleCodeState.innerHTML = `<span></span>${received ? '已收到' : '等待中'}`;
  if (!received) {
    singleCodeResult.innerHTML = `<div class="single-code-card waiting-code">
      <span class="public-spinner" aria-hidden="true"></span><strong>等待新验证码</strong>
      <small>收到后自动显示，最多保留 1 分钟。</small></div>`;
    return;
  }
  singleCodeResult.innerHTML = `<section class="single-code-card">
    <button type="button" class="copy-single-code" aria-label="复制验证码 ${escapeHtml(message.code)}">
      <strong>${escapeHtml(message.code)}</strong><span><i data-lucide="copy" class="icon"></i>复制验证码</span>
    </button>
    <div class="code-meta"><span data-expiry></span><time>${escapeHtml(formatMailDate(message.receivedAt,true))}</time></div>
    <small>${escapeHtml(message.sender || '未知发件人')}</small>
    ${previousCodeDetails(previous)}
    <button type="button" class="btn btn-secondary" data-open-original>查看原邮件</button>
  </section>`;
  updateTimers();
  singleCodeResult.querySelector('.copy-single-code').onclick = async () => {
    if (state.expiresAt<=Date.now()) return updateTimers();
    try { await copyCode(message.code,'验证码已复制'); }
    catch { showToast('复制失败，请手动复制'); }
  };
  singleCodeResult.querySelector('[data-open-original]').onclick = () => {
    if (state.mailbox?.address!==mailbox?.address) return;
    selectAccessMail('all');
    openMailMessage(message,mailMessageList.querySelector(`[data-message-id="${message.id}"]`));
  };
}

function bindMessageItems(messages) {
  for (const message of messages) {
    const button = mailMessageList.querySelector(`[data-message-id="${message.id}"]`);
    if (button) button.addEventListener('click', () => openMailMessage(message, button));
  }
}

function updateMailListState(loadedCount, state = mailStates.all) {
  const visibleCount = mailMessageList.children.length;
  mailVisibleCount.textContent = `${visibleCount} 封`;
  mailListEmpty.classList.toggle('hidden', mailMessageList.children.length > 0 || state.loading || Boolean(state.cursor));
  mailLoadMoreButton.classList.toggle('hidden', !state.cursor || state.loading);
  if (state.loading) mailListStatus.textContent = mailMessageList.children.length ? '正在加载更多邮件...' : '正在加载邮件...';
  else if (mailMessageList.children.length) mailListStatus.textContent = loadedCount ? `已加载 ${mailMessageList.children.length} 封邮件` : '';
  else mailListStatus.textContent = '';
}

async function loadMessages({ reset = false, unlock = false, search = false, state = mailState } = {}) {
  if (state!==mailStates[state.filter] || !state.token || (state.loading && !search)) return false;
  if (!reset && (state.filter === 'code' || !state.cursor)) return false;
  state.loading = true;
  const requestId = ++state.requestId;
  const token = state.token;
  if (search && state.filter==='all') resetMailDetail(state);
  if (search && state.filter==='code') renderSingleCodeResult(null,state.mailbox);
  if (state.filter==='all') updateMailListState(0,state);
  updateTimers();
  try {
    const data = await request('/api/query', {
      token,
      cursor: reset ? null : state.cursor,
      limit: state.filter === 'code' ? 2 : undefined,
      ...mailFilters(state)
    });
    if (requestId !== state.requestId) return false;
    const messages = Array.isArray(data.messages) ? data.messages : [];
    updateMailbox(data, state);
    if (state.filter === 'code') {
      renderSingleCodeResult(messages[0] || null, data.mailbox, messages[1]);
      state.cursor = null;
    } else {
      const scrollTop = search ? 0 : mailListPane.scrollTop;
      // Keep already loaded pages when the refreshed first page still overlaps the list.
      const boundary = reset && !search && data.nextCursor && messages.length
        ? mailMessageList.querySelector(`[data-message-id="${messages.at(-1).id}"]`)
        : null;
      const keepTail = Boolean(boundary?.nextElementSibling);
      if (keepTail) {
        while (boundary.previousElementSibling) boundary.previousElementSibling.remove();
        boundary.remove();
      } else if (reset) {
        mailMessageList.replaceChildren();
      }
      mailMessageList.insertAdjacentHTML(reset ? 'afterbegin' : 'beforeend', messages.map(renderMessageItem).join(''));
      bindMessageItems(messages);
      if (reset) {
        mailListPane.scrollTop = scrollTop;
        mailMessageList.querySelector(`[data-message-id="${state.selectedId}"]`)?.classList.add('active');
      }
      if (!keepTail) state.cursor = data.nextCursor || null;
    }
    if (reset) {
      state.latestId = Number(messages[0]?.id || 0) || null;
      if (state.filter === 'all') newMailBanner.classList.add('hidden');
    }
    state.lastRefreshAt = new Date().toISOString();
    state.resultsVisible = true;
    state.error = '';
    if (unlock) mailTokenInput.value = '';
    if (state === mailState) {
      mailErrorBox.textContent = '';
      if (unlock) {
        mailTokenInput.required = false;
        updateMailFilterUi();
      }
      setRefreshLabel(state);
      scheduleMailRefresh(data.mailbox?.refreshAfterSeconds || 15,state);
    }
    renderIcons();
    return true;
  } catch (error) {
    if (requestId !== state.requestId) return false;
    if (unlock) state.token = '';
    if (error.status===401 && state.resultsVisible) {
      clearSingleMailbox();
      reportMailError(mailState,error);
      return false;
    }
    throw error;
  } finally {
    if (requestId === state.requestId) {
      state.loading = false;
      updateTimers();
      if (state.filter === 'all') updateMailListState(mailMessageList.children.length, state);
    }
  }
}

newMailBanner.addEventListener('click', async () => {
  newMailBanner.classList.add('hidden');
  try { await loadMessages({ reset: true }); } catch (error) { mailListStatus.textContent = error.message; }
});

async function openMailMessage(message, button) {
  const state = mailStates.all;
  state.selectedId = Number(message.id);
  state.selectedAt = Date.parse(message.receivedAt);
  mailMessageList.querySelectorAll('.public-message-item').forEach((item) => item.classList.toggle('active', item === button));
  mailDetail.classList.add('mobile-visible');
  mailResultsPane.classList.add('show-detail');
  mailDetail.innerHTML = '<div class="public-detail-loading"><span class="public-spinner"></span><span>正在加载邮件正文...</span></div>';
  try {
    const data = await request('/api/query/message', { token: state.token, messageId: Number(message.id) });
    if (state!==mailStates.all || state.selectedId !== Number(message.id)) return;
    const detail = data.message;
    mailDetail.scrollTop=0;
    mailDetail.innerHTML = `<header class="public-detail-head">
      <button class="public-mobile-back" type="button" title="返回邮件列表" aria-label="返回邮件列表"><i data-lucide="arrow-left"></i></button>
      <div><span class="pane-kicker">MESSAGE</span><h1>${escapeHtml(detail.subject || '无主题')}</h1></div>
    </header>
    <dl class="public-detail-meta">
      <div><dt>发件人</dt><dd>${escapeHtml(detail.sender || '未知发件人')}</dd></div>
      <div><dt>收到时间</dt><dd>${escapeHtml(formatMailDate(detail.receivedAt, true))}</dd></div>
    </dl>
    <section class="public-detail-content"><div class="public-detail-content-label"><i data-lucide="align-left"></i><span>邮件内容</span></div><pre class="public-detail-body"></pre></section>`;
    mailDetail.querySelector('.public-detail-body').textContent = (detail.truncated ? '邮件较大，仅显示已保存的部分。\n\n' : '') + (detail.body || '这封邮件没有可显示的内容。');
    mailDetail.querySelector('.public-mobile-back').addEventListener('click', () => {
      mailDetail.classList.remove('mobile-visible');
      mailResultsPane.classList.remove('show-detail');
    });
    renderIcons();
  } catch (error) {
    if (state!==mailStates.all || state.selectedId!==Number(message.id)) return;
    mailDetail.innerHTML = `<div class="public-detail-empty"><strong>正文加载失败</strong><span>${escapeHtml(error.message)}</span><button type="button" class="btn btn-secondary">返回邮件列表</button></div>`;
    mailDetail.querySelector('button').onclick = ()=>resetMailDetail();
    renderIcons();
  }
}

function parseBatchTokens() {
  return mailBatchTokensInput.value.split(/\r?\n/).map((token) => token.trim()).filter(Boolean);
}

function splitQueryTokens(tokens, size = 50) {
  const batches = [];
  for (let index = 0; index < tokens.length; index += size) batches.push(tokens.slice(index, index + size));
  return batches;
}

async function requestBatchTokens(url, tokens, extra = {}) {
  const results = tokens.map((_,index) => ({index,status:'unavailable',message:null,messages:[]}));
  const batches = splitQueryTokens(tokens);
  const isCode = url === '/api/query/batch';
  // Keep one group in flight per page. Complete healthy groups before retrying failures.
  if (batches.length > 1) await new Promise(resolve => setTimeout(resolve, Math.random() * 250));
  let pending = Array.from(batches.keys());
  const retryUntil = new Map();
  for (let attempt = 0; pending.length && attempt < 4; attempt++) {
    const retry = [];
    for (const batchIndex of pending) {
      if (attempt && Date.now() >= retryUntil.get(batchIndex)) continue;
      if (!attempt) retryUntil.set(batchIndex, Date.now() + 20000);
      const batch = batches[batchIndex];
      const offset = batchIndex * 50;
      try {
        const data = await request(url, { ...extra, tokens: batch, includePrevious: isCode });
        if (!Array.isArray(data.results) || data.results.length !== batch.length ||
            !data.results.every((item,index) => item?.index === index && item.status)) {
          throw new Error('批量查询结果不完整');
        }
        for (const item of data.results) results[offset+item.index] = {...item,index:offset+item.index};
      } catch (error) {
        const temporary = !error.status || error.status >= 500 || [408,429].includes(error.status);
        if (temporary && Date.now() < retryUntil.get(batchIndex)) retry.push(batchIndex);
      }
    }
    pending = retry;
    if (pending.length && attempt < 3) {
      const delay = (400 + Math.random() * 600) * 2 ** attempt;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  return {results, failed:results.filter(item => item.status === 'unavailable').length};
}

function mailBatchStatus(item) {
  if (item.status === 'unavailable') return '<span class="batch-status waiting"><span></span>待重试</span>';
  if (item.status === 'received') return '<span class="batch-status received"><span></span>已收到</span>';
  if (item.status === 'waiting') return '<span class="batch-status waiting"><span></span>等待中</span>';
  if (item.status === 'invalid_format') return '<span class="batch-status invalid"><span></span>格式错误</span>';
  return '<span class="batch-status invalid"><span></span>密钥无效</span>';
}

function renderBatchRow(item) {
  return `<section class="batch-result-row batch-${item.status}">
      <div class="batch-result-identity"><span class="batch-row-index">${item.index + 1}</span><div><strong>${escapeHtml(item.address || `查询项 ${item.index + 1}`)}</strong><small data-batch-expiry>${item.address ? '验证码对应邮箱' : '独立查询密钥'}</small></div></div>
      <div class="batch-result-state">${mailBatchStatus(item)}</div>
      <div class="batch-result-code">${item.message ? `<strong>${escapeHtml(item.message.code)}</strong><small>发件人：${escapeHtml(item.message.sender || '未知发件人')}</small>` : `<strong>------</strong><small>${item.status === 'unavailable' ? '本次查询失败，将自动重试' : item.status === 'invalid_format' ? '请使用 cv_ 密钥或邮箱--密钥格式' : item.status === 'invalid' ? '查询密钥不存在或已失效' : activeBatchKeyword ? '暂无匹配的有效验证码' : '等待最新验证码'}</small>`}${previousCodeDetails(item.previous)}</div>
      <div class="batch-result-action">${item.message ? `<button class="btn btn-secondary btn-icon" type="button" data-copy-batch-code="${item.index}" title="复制验证码" aria-label="复制验证码"><i data-lucide="copy" class="icon"></i></button>` : ''}</div>
    </section>`;
}

function updateBatchTimers() {
  if (!displayedBatch.length) return;
  const now = Date.now();
  let expired = false;
  for (const item of displayedBatch) {
    if (!item.message) continue;
    const left = Math.ceil((item.message.displayUntil - now) / 1000);
    if (left <= 0 || item.previous?.displayUntil <= now) expired = true;
    else if (inboxWorkspace.dataset.view === 'batch') item.label.textContent = remainingLabel(left);
  }
  if (expired) renderMailBatch({results:displayedBatch});
}

function renderMailBatch(data) {
  const codes = displayCodes(data.results.map(item => item.message), 'batch');
  const previous = displayCodes(data.results.map(item => item.previous), 'batch');
  const rows = data.results.map(({index,address,status},i) => ({
    index,address,status:status==='received' && !codes[i] ? 'waiting' : status,message:codes[i],previous:codes[i] ? previous[i] : null
  }));
  const received = rows.filter(item => item.status === 'received').length;
  const failed = rows.filter(item => item.status === 'unavailable').length;
  const waiting = rows.filter(item => item.status === 'waiting').length + failed;
  mailBatchErrorBox.textContent = failed ? `有 ${failed} 个查询项暂时失败，将自动重试。` : '';
  const invalid = rows.length - received - waiting;
  const reset = !displayedBatch.length || displayedBatch.length !== rows.length;
  if (reset) mailBatchResultBox.innerHTML = `<div class="batch-result-scroll"><div class="batch-result-list"></div></div>`;
  const list = mailBatchResultBox.querySelector('.batch-result-list');
  let changed = reset;
  for (const [i,item] of rows.entries()) {
    const old = displayedBatch[i];
    if (reset) list.insertAdjacentHTML('beforeend',renderBatchRow(item));
    else if (old.status !== item.status || old.address !== item.address || old.message?.id !== item.message?.id || old.previous?.id !== item.previous?.id) {
      list.children[i].outerHTML = renderBatchRow(item);
      changed = true;
    }
    if (item.message) item.label = list.children[i].querySelector('[data-batch-expiry]');
  }
  displayedBatch = rows;
  if (!changed) return;
  mailBatchPlaceholder.classList.add('hidden');
  mailBatchToolbar.classList.remove('hidden');
  mailBatchResultBox.classList.remove('hidden');
  mailBatchToolbar.innerHTML = `<div class="batch-summary-stats">
      <div class="batch-summary-stat received"><span class="batch-summary-icon"><i data-lucide="circle-check" class="icon"></i></span><span><small>已收到</small><strong>${received}</strong></span></div>
      <div class="batch-summary-stat waiting"><span class="batch-summary-icon"><i data-lucide="clock-3" class="icon"></i></span><span><small>等待中</small><strong>${waiting}</strong></span></div>
      <div class="batch-summary-stat invalid"><span class="batch-summary-icon"><i data-lucide="circle-alert" class="icon"></i></span><span><small>无效</small><strong>${invalid}</strong></span></div>
    </div>
    <button id="refresh-mail-batch" class="btn btn-primary batch-refresh-button${waiting || received ? ' is-auto-refreshing' : ''}" type="button" title="立即刷新并继续自动接收"><i data-lucide="refresh-cw" class="icon"></i><span>自动刷新</span></button>`;
  mailBatchToolbar.querySelector('#refresh-mail-batch').addEventListener('click', refreshMailBatch);
  updateBatchTimers();
  renderIcons();
}

mailBatchResultBox.addEventListener('click', event => {
  const button = event.target.closest('[data-copy-batch-code]');
  if (!button) return;
  const message = displayedBatch[Number(button.dataset.copyBatchCode)]?.message;
  if (!message || message.displayUntil <= Date.now()) return updateBatchTimers();
  copyCode(message.code, '验证码已复制').catch(() => showToast('复制失败，请手动复制'));
});

function scheduleBatchRefresh() {
  clearTimeout(mailBatchRefreshTimer);
  if (inboxWorkspace.dataset.view !== 'batch') return;
  if (document.hidden || !hasBatchReceivers()) {
    stopCodeWatch();
    return;
  }
  syncCodeWatch();
  mailBatchRefreshTimer = setTimeout(() => refreshMailBatch(), 15000);
}

async function refreshMailBatch() {
  if (mailBatchRefreshInFlight || !activeMailBatchTokens.length) return;
  const tokens = activeMailBatchTokens;
  mailBatchRefreshInFlight = true;
  const refreshButton = mailBatchToolbar.querySelector('#refresh-mail-batch');
  if (refreshButton) refreshButton.disabled = true;
  mailBatchErrorBox.textContent = '';
  try {
    const data = await requestBatchTokens('/api/query/batch', tokens, { keyword: activeBatchKeyword });
    if (tokens === activeMailBatchTokens && !document.hidden && inboxWorkspace.dataset.view === 'batch') renderMailBatch(data);
  } catch (error) {
    if (tokens === activeMailBatchTokens) mailBatchErrorBox.textContent = error.message;
  } finally {
    if (tokens !== activeMailBatchTokens) return;
    mailBatchRefreshInFlight = false;
    if (refreshButton) refreshButton.disabled = false;
    scheduleBatchRefresh();
  }
}

function parseBatchInboxTokens(value = batchInboxTokensInput.value) {
  return value.split(/\r?\n/).map((token) => token.trim()).filter(Boolean);
}

function batchInboxStateLabel(item) {
  if (item.status === 'unavailable') return '<span class="batch-inbox-state delayed"><span></span>查询失败</span>';
  if (item.status === 'invalid_format') return '<span class="batch-inbox-state invalid"><span></span>格式错误</span>';
  if (item.status === 'invalid') return '<span class="batch-inbox-state invalid"><span></span>密钥无效</span>';
  if (item.mailbox?.state === 'delayed') return '<span class="batch-inbox-state delayed"><span></span>同步延迟</span>';
  if (item.mailbox?.state === 'paused') return '<span class="batch-inbox-state invalid"><span></span>邮箱已暂停</span>';
  if (Number(item.mailbox?.matchedMessages || 0) > 0) return '<span class="batch-inbox-state ready"><span></span>有邮件</span>';
  return `<span class="batch-inbox-state empty"><span></span>${batchInboxState.keyword ? '无匹配邮件' : '暂无邮件'}</span>`;
}

function renderBatchInboxMessage(message, mailboxIndex) {
  const active = batchInboxState.selectedMailboxIndex === mailboxIndex && Number(batchInboxState.selectedMessageId) === Number(message.id);
  return `<button class="batch-inbox-message ${active ? 'active' : ''}" type="button" data-batch-inbox-message="${message.id}" data-mailbox-index="${mailboxIndex}">
    <span class="batch-inbox-message-avatar">${escapeHtml(String(message.sender || '?').trim().charAt(0).toUpperCase() || '?')}</span>
    <span class="batch-inbox-message-copy"><span class="batch-inbox-message-line"><strong>${escapeHtml(message.sender || '未知发件人')}</strong><time datetime="${escapeHtml(message.receivedAt)}">${escapeHtml(formatMailDate(message.receivedAt))}</time></span><span class="batch-inbox-message-subject">${escapeHtml(message.subject || '无主题')}</span><span class="batch-inbox-message-preview">${escapeHtml(message.bodyPreview || '这封邮件没有可显示的内容。')}</span></span>
    <i data-lucide="chevron-right" class="batch-inbox-message-arrow"></i>
  </button>`;
}

function selectedBatchInboxItem() {
  return batchInboxState.results.find((item) => item.index === batchInboxState.selectedMailboxIndex) || null;
}

function updateBatchInboxSelection() {
  batchInboxMailboxes.querySelectorAll('[data-batch-inbox-mailbox]').forEach((button) => {
    button.classList.toggle('active', Number(button.dataset.batchInboxMailbox) === batchInboxState.selectedMailboxIndex);
  });
  batchInboxMessages.querySelectorAll('[data-batch-inbox-message]').forEach((button) => {
    const active = Number(button.dataset.mailboxIndex) === batchInboxState.selectedMailboxIndex
      && Number(button.dataset.batchInboxMessage) === Number(batchInboxState.selectedMessageId);
    button.classList.toggle('active', active);
  });
}

function renderBatchInboxMailboxes() {
  batchInboxMailboxes.innerHTML = batchInboxState.results.map((item) => {
    const mailbox = item.mailbox;
    const count = Number(mailbox?.matchedMessages || 0);
    const countLabel = batchInboxState.keyword ? `${count} 封匹配 / ${Number(mailbox?.totalMessages || 0)} 封` : `${Number(mailbox?.totalMessages || 0)} 封`;
    const title = mailbox?.address || `查询项 ${item.index + 1}`;
    const latest = item.status === 'unavailable' ? '请刷新重试' : mailbox?.lastMessageAt ? `最近 ${formatMailDate(mailbox.lastMessageAt, true)}` : '暂无邮件';
    const invalid = item.status === 'invalid' || item.status === 'invalid_format';
    return `<button class="batch-inbox-mailbox ${batchInboxState.selectedMailboxIndex === item.index ? 'active' : ''} ${invalid ? 'is-invalid' : ''}" type="button" data-batch-inbox-mailbox="${item.index}">
      <span class="batch-inbox-group-index">${item.index + 1}</span>
      <span class="batch-inbox-group-identity"><strong>${escapeHtml(title)}</strong><small>${mailbox ? escapeHtml(countLabel) + ' · ' : ''}${escapeHtml(latest)}</small></span>
      <span class="batch-inbox-group-state">${batchInboxStateLabel(item)}</span>
      <i data-lucide="chevron-right" class="batch-inbox-mailbox-arrow"></i>
    </button>`;
  }).join('');
  batchInboxMailboxes.querySelectorAll('[data-batch-inbox-mailbox]').forEach((button) => button.addEventListener('click', () => {
    selectBatchInboxMailbox(Number(button.dataset.batchInboxMailbox), { navigate: true });
  }));
}

function renderBatchInboxMessages() {
  const item = selectedBatchInboxItem();
  const title = item?.mailbox?.address || (item ? `查询项 ${item.index + 1}` : '邮件');
  batchInboxSelectedMailbox.textContent = title;
  if (!item) {
    batchInboxMessages.innerHTML = '<div class="batch-inbox-empty"><i data-lucide="mail-search"></i><span>请选择一个邮箱查看邮件。</span></div>';
  } else if (item.status === 'unavailable') {
    batchInboxMessages.innerHTML = '<div class="batch-inbox-empty"><span>本次查询失败，请点击右上角刷新重试。</span></div>';
  } else if (item.status === 'invalid_format') {
    batchInboxMessages.innerHTML = '<div class="batch-inbox-empty"><i data-lucide="key-round"></i><span>格式错误，请使用 cv_ 密钥或邮箱--密钥格式。</span></div>';
  } else if (item.status === 'invalid') {
    batchInboxMessages.innerHTML = '<div class="batch-inbox-empty"><i data-lucide="key-round"></i><span>查询密钥不存在或已失效，请检查后重新导入。</span></div>';
  } else if (item.messages.length) {
    batchInboxMessages.innerHTML = `<div class="batch-inbox-message-list">${item.messages.map((message) => renderBatchInboxMessage(message, item.index)).join('')}</div>${item.nextCursor ? `<div class="batch-inbox-load"><button class="btn btn-secondary" type="button" data-batch-inbox-more="${item.index}"><i data-lucide="chevrons-down" class="icon"></i><span>加载更多</span></button></div>` : ''}`;
  } else {
    batchInboxMessages.innerHTML = `<div class="batch-inbox-empty"><i data-lucide="mail-search"></i><span>${batchInboxState.keyword ? '这个邮箱没有匹配的邮件。' : '这个邮箱暂无邮件。'}</span></div>`;
  }
  batchInboxMessages.querySelectorAll('[data-batch-inbox-message]').forEach((button) => button.addEventListener('click', () => {
    const mailboxIndex = Number(button.dataset.mailboxIndex);
    const item = batchInboxState.results.find((result) => result.index === mailboxIndex);
    const message = item?.messages.find((candidate) => Number(candidate.id) === Number(button.dataset.batchInboxMessage));
    if (message) openBatchInboxMessage(mailboxIndex, message);
  }));
  batchInboxMessages.querySelectorAll('[data-batch-inbox-more]').forEach((button) => button.addEventListener('click', () => loadMoreBatchInbox(Number(button.dataset.batchInboxMore), button)));
}

function resetBatchInboxDetail() {
  batchInboxState.selectedMessageId = null;
  batchInboxWorkspace.classList.remove('show-detail');
  batchInboxMessageDetail.innerHTML = '<div class="public-detail-empty"><span class="public-detail-empty-icon public-symbol-icon" aria-hidden="true">📨</span><strong>选择一封邮件</strong><span>点击中间的邮件后，在这里查看邮件内容。</span></div>';
}

function selectBatchInboxMailbox(index, { navigate = false } = {}) {
  if (!batchInboxState.results.some((item) => item.index === index)) return;
  const changed = batchInboxState.selectedMailboxIndex !== index;
  batchInboxState.selectedMailboxIndex = index;
  if (changed) resetBatchInboxDetail();
  updateBatchInboxSelection();
  renderBatchInboxMessages();
  if (navigate) {
    batchInboxWorkspace.classList.add('show-messages');
    batchInboxWorkspace.classList.remove('show-detail');
  }
  renderIcons();
}

function renderBatchInbox() {
  const results = batchInboxState.results;
  const valid = results.filter(item => item.mailbox);
  const failed = results.filter(item => item.status === 'unavailable').length;
  const invalid = results.length - valid.length - failed;
  const withMail = valid.filter((item) => Number(item.mailbox?.matchedMessages || 0) > 0).length;
  const total = valid.reduce((sum, item) => sum + Number(item.mailbox?.totalMessages || 0), 0);
  const matched = valid.reduce((sum, item) => sum + Number(item.mailbox?.matchedMessages || 0), 0);
  batchInboxSummary.innerHTML = `<div><span>邮箱</span><strong>${valid.length}</strong></div><div><span>${batchInboxState.keyword ? '匹配邮箱' : '有邮件'}</span><strong>${withMail}</strong></div><div><span>${batchInboxState.keyword ? '匹配邮件' : '邮件总数'}</span><strong>${batchInboxState.keyword ? matched : total}</strong></div><div><span>无效密钥</span><strong>${invalid}</strong></div>`;
  renderBatchInboxMailboxes();
  renderBatchInboxMessages();
  batchInboxStatus.classList.toggle('sr-only',!failed);
  batchInboxStatus.textContent = failed ? `有 ${failed} 个查询项加载失败，请刷新重试。` : batchInboxState.keyword ? `正在显示“${batchInboxState.keyword}”的分组搜索结果` : `已加载 ${results.length} 个查询项`;
  renderIcons();
}

async function loadBatchInbox({ preserveSelection = true, errorBox = batchInboxErrorBox } = {}) {
  if (batchInboxInFlight || !activeBatchInboxTokens.length) return;
  batchInboxInFlight = true;
  errorBox.textContent = '';
  batchInboxStatus.textContent = '正在查询邮件…';
  refreshBatchInboxButton.disabled = true;
  const tokens = activeBatchInboxTokens;
  const previousItem = selectedBatchInboxItem();
  const previousAddress = previousItem?.mailbox?.address || '';
  const previousIndex = batchInboxState.selectedMailboxIndex;
  const previousMessage = batchInboxState.selectedMessageId;
  try {
    const keyword = batchInboxSearchInput.value.trim();
    const data = await requestBatchTokens('/api/query/batch-inbox', tokens, { keyword, limitPerMailbox: 20 });
    if (tokens !== activeBatchInboxTokens || keyword !== batchInboxSearchInput.value.trim()) return;
    if (data.failed === data.results.length && (!batchInboxState.initialized || batchInboxImportDialog.open)) {
      throw new Error('批量查询暂时失败，请稍后重试。');
    }
    batchInboxState.results = data.results;
    batchInboxState.keyword = keyword;
    const preserved = preserveSelection && (batchInboxState.results.find((item) => previousAddress && item.mailbox?.address === previousAddress)
      || batchInboxState.results.find((item) => item.index === previousIndex));
    const firstWithMail = batchInboxState.results.find((item) => item.status !== 'invalid' && item.status !== 'invalid_format' && Number(item.mailbox?.matchedMessages || 0) > 0);
    const firstValid = batchInboxState.results.find(item => item.mailbox);
    const initial = preserved || firstWithMail || firstValid || batchInboxState.results[0] || null;
    batchInboxState.selectedMailboxIndex = initial?.index ?? null;
    const keepDetail = previousMessage!==null && previousMessage===batchInboxState.selectedMessageId &&
      preserveSelection && previousAddress && previousAddress===initial?.mailbox?.address &&
      previousIndex===initial?.index && initial.messages?.some(message=>Number(message.id)===batchInboxState.selectedMessageId);
    batchInboxState.initialized = true;
    batchInboxPlaceholder.classList.add('hidden');
    batchInboxResultBox.classList.remove('hidden');
    batchInboxForm.classList.add('hidden');
    if (!keepDetail) resetBatchInboxDetail();
    renderBatchInbox();
    return true;
  } catch (error) {
    batchInboxStatus.textContent = '';
    errorBox.textContent = error.message;
    return false;
  } finally {
    batchInboxInFlight = false;
    refreshBatchInboxButton.disabled = false;
    if (tokens !== activeBatchInboxTokens || (batchInboxState.keyword !== batchInboxSearchInput.value.trim() && !errorBox.textContent)) {
      clearTimeout(batchInboxSearchTimer);
      batchInboxSearchTimer = setTimeout(() => loadBatchInbox(), 100);
    }
  }
}

async function loadMoreBatchInbox(index, button) {
  const item = batchInboxState.results.find((result) => result.index === index);
  const token = activeBatchInboxTokens[index];
  if (!item?.nextCursor || !token) return;
  button.disabled = true;
  try {
    const data = await request('/api/query/batch-inbox', {
      tokens: [token],
      keyword: batchInboxState.keyword,
      limitPerMailbox: 20,
      cursor: item.nextCursor
    });
    const next = data.results?.[0];
    if (!next || next.status === 'invalid' || next.status === 'invalid_format') throw new Error('这个邮箱的查询密钥无效');
    item.messages.push(...next.messages);
    item.nextCursor = next.nextCursor;
    renderBatchInboxMessages();
    renderIcons();
  } catch (error) {
    batchInboxErrorBox.textContent = error.message;
    button.disabled = false;
  }
}

async function openBatchInboxMessage(index, message) {
  const token = activeBatchInboxTokens[index];
  if (!token) return;
  batchInboxState.selectedMailboxIndex = index;
  batchInboxState.selectedMessageId = Number(message.id);
  updateBatchInboxSelection();
  batchInboxWorkspace.classList.add('show-messages', 'show-detail');
  batchInboxMessageDetail.innerHTML = '<div class="public-detail-loading"><span class="public-spinner"></span><span>正在加载邮件正文...</span></div>';
  try {
    const data = await request('/api/query/message', { token, messageId: Number(message.id) });
    if (batchInboxState.selectedMailboxIndex !== index || Number(batchInboxState.selectedMessageId) !== Number(message.id)) return;
    const detail = data.message;
    batchInboxMessageDetail.innerHTML = `<header class="public-detail-head"><button class="public-mobile-back" type="button" data-batch-inbox-back-messages title="返回邮件列表" aria-label="返回邮件列表"><i data-lucide="arrow-left"></i></button><div><span class="pane-kicker">MESSAGE</span><h1>${escapeHtml(detail.subject || '无主题')}</h1></div></header><dl class="public-detail-meta"><div><dt>发件人</dt><dd>${escapeHtml(detail.sender || '未知发件人')}</dd></div><div><dt>收到时间</dt><dd>${escapeHtml(formatMailDate(detail.receivedAt, true))}</dd></div></dl><section class="public-detail-content"><div class="public-detail-content-label"><i data-lucide="align-left"></i><span>邮件内容</span></div><pre class="public-detail-body"></pre></section>`;
    batchInboxMessageDetail.querySelector('.public-detail-body').textContent = (detail.truncated ? '邮件较大，仅显示已保存的部分。\n\n' : '') + (detail.body || '这封邮件没有可显示的内容。');
    batchInboxMessageDetail.querySelector('[data-batch-inbox-back-messages]').addEventListener('click', () => batchInboxWorkspace.classList.remove('show-detail'));
    renderIcons();
  } catch (error) {
    if (batchInboxState.selectedMailboxIndex !== index || batchInboxState.selectedMessageId !== Number(message.id)) return;
    batchInboxMessageDetail.innerHTML = `<div class="batch-inbox-detail-error"><i data-lucide="circle-alert"></i><strong>正文加载失败</strong><span>${escapeHtml(error.message)}</span><button class="btn btn-secondary" type="button" data-batch-inbox-back-messages>返回邮件列表</button></div>`;
    batchInboxMessageDetail.querySelector('[data-batch-inbox-back-messages]').addEventListener('click', () => batchInboxWorkspace.classList.remove('show-detail'));
    renderIcons();
  }
}

function totpPlatform(issuer) {
  const value = String(issuer || '').trim();
  const normalized = value.toLowerCase();
  if (/google|gmail/.test(normalized)) return { tone: 'google', mark: 'G' };
  if (/microsoft|outlook|office|azure/.test(normalized)) return { tone: 'microsoft', mark: 'M' };
  if (/github/.test(normalized)) return { tone: 'github', mark: 'GH' };
  if (/apple|icloud/.test(normalized)) return { tone: 'apple', mark: 'A' };
  if (/discord/.test(normalized)) return { tone: 'discord', mark: 'D' };
  if (/telegram/.test(normalized)) return { tone: 'telegram', mark: 'T' };
  return { tone: 'default', mark: value ? value.slice(0, 1).toUpperCase() : '2F' };
}

function renderTotpAvatar(issuer) {
  const platform = totpPlatform(issuer);
  return `<span class="totp-platform-avatar tone-${platform.tone}" aria-hidden="true">${escapeHtml(platform.mark)}</span>`;
}

function renderTotps() {
  const entries = [...activeTotps.values()];
  totpPlaceholder.classList.toggle('hidden', Boolean(entries.length));
  totpResultBox.classList.toggle('hidden', !entries.length);
  if (!entries.length) {
    clearInterval(totpCountdownTimer);
    totpResultBox.replaceChildren();
    return;
  }
  totpResultBox.innerHTML = `<div class="result-meta totp-result-meta"><strong>动态码</strong><span>${entries.length} 个账号</span></div><div class="totp-entry-list">${entries.map((item) => `<section class="totp-entry" data-totp-entry="${item.id}">
    <div class="totp-entry-head"><div class="totp-identity">${renderTotpAvatar(item.issuer)}<div><h2>${escapeHtml(item.issuer || '2FA 账号')}</h2><p>${escapeHtml(item.accountName || '动态验证码')}</p></div></div><button class="btn btn-danger btn-icon" type="button" data-remove-totp="${item.id}" title="从当前页面移除" aria-label="从当前页面移除"><i data-lucide="x" class="icon"></i></button></div>
    <div class="totp-code-line"><span class="code-value totp-code-value">${escapeHtml(item.code)}</span><button class="btn btn-secondary btn-icon" type="button" data-copy-totp="${item.id}" title="复制 2FA 验证码" aria-label="复制 2FA 验证码"><i data-lucide="copy" class="icon"></i></button></div>
    <div class="totp-entry-foot"><span class="totp-live-dot"></span><span data-totp-remaining="${item.id}"></span><span class="totp-status">${item.saved ? '已保存' : '仅本页'}</span></div>
  </section>`).join('')}</div>`;
  document.querySelectorAll('[data-copy-totp]').forEach((button) => button.addEventListener('click', () => copyCode(activeTotps.get(button.dataset.copyTotp).code, '2FA 验证码已复制')));
  document.querySelectorAll('[data-remove-totp]').forEach((button) => button.addEventListener('click', () => {
    activeTotps.delete(button.dataset.removeTotp);
    renderTotps();
  }));
  renderIcons();
  startTotpCountdown();
}

function startTotpCountdown() {
  clearInterval(totpCountdownTimer);
  const update = () => {
    let shouldRefresh = false;
    for (const item of activeTotps.values()) {
      const remaining = Math.max(0, Math.ceil((item.expiresAt - Date.now()) / 1000));
      const label = document.querySelector(`[data-totp-remaining="${item.id}"]`);
      if (label) label.textContent = remaining ? `${remaining} 秒后自动刷新` : '正在生成最新动态码';
      if (!remaining) shouldRefresh = true;
    }
    if (shouldRefresh) refreshTotps();
  };
  update();
  totpCountdownTimer = setInterval(update, 1000);
}

async function detectQrCode(file) {
  if (!('BarcodeDetector' in window)) throw new Error('当前浏览器不支持本地二维码识别，请直接粘贴原始密钥或 otpauth 地址');
  const supported = await BarcodeDetector.getSupportedFormats();
  if (!supported.includes('qr_code')) throw new Error('当前浏览器未启用二维码识别，请直接粘贴原始密钥');
  const bitmap = await createImageBitmap(file);
  try {
    const codes = await new BarcodeDetector({ formats: ['qr_code'] }).detect(bitmap);
    const value = codes[0]?.rawValue || '';
    if (!value.toLowerCase().startsWith('otpauth://totp/')) throw new Error('图片中没有识别到标准 TOTP 二维码');
    return value;
  } finally {
    bitmap.close();
  }
}

async function refreshTotps() {
  if (totpRefreshInFlight || !activeTotps.size) return;
  totpRefreshInFlight = true;
  try {
    await Promise.all([...activeTotps.values()].map(async item => {
      const next = await localTotp(item.key);
      if (activeTotps.get(item.id) !== item) return;
      Object.assign(item, next);
      const code = totpResultBox.querySelector(`[data-totp-entry="${item.id}"] .totp-code-value`);
      if (code) code.textContent = next.code;
    }));
    if (activeTotps.size) startTotpCountdown();
  } catch (error) {
    clearInterval(totpCountdownTimer);
    totpErrorBox.textContent = error.message;
  } finally {
    totpRefreshInFlight = false;
  }
}

const lastPanelView = { code:'mail', email:'mail', totp:'totp' };
document.querySelectorAll('[data-public-view], [data-mode-panel][data-mode="single"]').forEach(button=>{
  button.addEventListener('click',()=>{
    const panel=button.dataset.primaryPanel;
    const view=button.dataset.modePanel ? (button.dataset.publicView || 'mail') : lastPanelView[panel];
    if (view==='mail') return selectAccessMail(panel==='code' ? 'code' : 'all');
    if (inboxWorkspace.dataset.view===view) return;
    leaveSingleView();
    setPublicView(view);
  });
});

setInterval(updateTimers,1000);
selectAccessMail('code');

mailForm.addEventListener('submit',async event=>{
  event.preventDefault();
  const state = mailState;
  if (state.loading) return;
  if (state.resultsVisible) {
    clearTimeout(state.searchTimer);
    state.searchTimer=null;
    try { await loadMessages({reset:true,state,search:true}); }
    catch (error) { reportMailError(state,error); }
    return;
  }
  const filter = inboxWorkspace.dataset.primaryPanel === 'code' ? 'code' : 'all';
  const button = mailForm.querySelector(`[data-mail-filter="${filter}"]`);
  const label = button.querySelector('span');
  const original = label.textContent;
  state.error = mailErrorBox.textContent = '';
  const token = mailTokenInput.value.trim();
  if (!token || (token.includes('@') && !token.includes('--'))) {
    return reportMailError(state,new Error(token ? '邮箱地址不能单独查询，请输入查询密钥或邮箱--密钥' : '请输入查询密钥'));
  }
  state.token = token;
  button.disabled=true;
  label.textContent='查询中…';
  if (mailForm.contains(document.activeElement)) document.activeElement.blur();
  try {
    await loadMessages({reset:true,unlock:true,state});
  } catch (error) {
    if (state===mailStates[filter]) reportMailError(state,error);
  } finally {
    label.textContent=original;
    button.disabled=state.loading;
  }
});

function clearSingleMailbox() {
  stopCodeWatch();
  clearTimeout(mailRefreshTimer);
  for (const filter of ['code','all']) {
    clearTimeout(mailStates[filter].searchTimer);
    mailStates[filter].requestId++;
    mailStates[filter]=createMailState(filter);
  }
  mailState=mailStates[mailState.filter];
  mailForm.reset();
  mailTokenInput.required = true;
  mailErrorBox.textContent = '';
  clearMailSearchButton.classList.add('hidden');
  singleCodeResult.replaceChildren();
  singleCodeState.className='batch-inbox-state empty';
  singleCodeState.innerHTML='<span></span>等待中';
  newMailBanner.classList.add('hidden');
  mailMessageList.replaceChildren();
  mailListStatus.textContent='';
  resetMailDetail();
  updateMailFilterUi();
  mailView.scrollTop=0;
}

changeMailboxButton.addEventListener('click',()=>{
  clearSingleMailbox();
  mailTokenInput.focus({preventScroll:true});
});

refreshCurrentViewButton.addEventListener('click', async () => {
  refreshCurrentViewButton.disabled = true;
  try {
    const view = inboxWorkspace.dataset.view;
    if (view === 'mail') {
      if (!mailState.token) return void showToast('请先输入邮箱或查询密钥');
      newMailBanner.classList.add('hidden');
      if (!await loadMessages({ reset: true })) return;
    } else if (view === 'totp') {
      if (!activeTotps.size) return void showToast('请先查询动态码');
      await refreshTotps();
    }
    showToast('已刷新');
  } catch (error) {
    showToast(error.message || '刷新失败');
  } finally {
    updateTimers();
  }
});

mailLoadMoreButton.addEventListener('click', async () => {
  try { await loadMessages(); } catch (error) { mailListStatus.textContent = error.message; }
});

mailSearchScope.addEventListener('change', () => {
  const state = mailState;
  state.searchDays = mailSearchScope.value;
  if (!state.token || !state.resultsVisible) return;
  clearTimeout(state.searchTimer);
  state.searchTimer = null;
  loadMessages({reset:true, search:true, state}).catch(error => reportMailError(state,error));
});
mailSearchInput.addEventListener('input', () => {
  clearTimeout(mailState.searchTimer);
  clearMailSearchButton.classList.toggle('hidden', !mailSearchInput.value);
  const state = mailState;
  state.keyword = mailSearchInput.value.trim();
  if (!state.token || !state.resultsVisible) return;
  state.searchTimer = setTimeout(async () => {
    state.searchTimer=null;
    try { await loadMessages({ reset: true, search:true, state }); } catch (error) { reportMailError(state,error); }
  }, 350);
});

clearMailSearchButton.addEventListener('click', () => {
  mailSearchInput.value = '';
  mailSearchInput.dispatchEvent(new Event('input'));
  mailSearchInput.focus();
});

mailBatchTokensInput.addEventListener('input', () => {
  const count = parseBatchTokens().length;
  mailBatchCount.textContent = String(count);
  mailBatchCount.parentElement.classList.remove('danger-text');
});

mailBatchForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  mailBatchErrorBox.textContent = '';
  const tokens = parseBatchTokens();
  if (!tokens.length) return void (mailBatchErrorBox.textContent = '请至少输入一个查询密钥');
  const button = mailBatchForm.querySelector('[type="submit"]');
  button.disabled = true;
  clearTimeout(mailBatchRefreshTimer);
  stopCodeWatch();
  displayedBatch = [];
  mailBatchToolbar.classList.add('hidden');
  mailBatchResultBox.replaceChildren();
  activeMailBatchTokens = tokens;
  activeBatchKeyword = document.querySelector('#mail-batch-keyword').value.trim();
  mailBatchRefreshInFlight = true;
  syncCodeWatch();
  try {
    const data = await requestBatchTokens('/api/query/batch', tokens, { keyword: activeBatchKeyword });
    if (tokens === activeMailBatchTokens) renderMailBatch(data);
  } catch (error) {
    activeMailBatchTokens = [];
    mailBatchErrorBox.textContent = error.message;
  } finally {
    mailBatchRefreshInFlight = false;
    scheduleBatchRefresh();
    button.disabled = false;
  }
});

batchInboxTokensInput.addEventListener('input', () => {
  const count = parseBatchInboxTokens().length;
  batchInboxCount.textContent = String(count);
  batchInboxCount.parentElement.classList.remove('danger-text');
});

batchInboxForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  batchInboxErrorBox.textContent = '';
  const tokens = parseBatchInboxTokens();
  if (!tokens.length) return void (batchInboxErrorBox.textContent = '请至少输入一个查询密钥');
  const button = batchInboxForm.querySelector('[type="submit"]');
  button.disabled = true;
  activeBatchInboxTokens = tokens;
  batchInboxState = { results: [], keyword: '', selectedMailboxIndex: null, selectedMessageId: null, initialized: false };
  batchInboxSearchInput.value = '';
  clearBatchInboxSearchButton.classList.add('hidden');
  try {
    await loadBatchInbox({ preserveSelection: false });
  } finally {
    button.disabled = false;
  }
});

batchInboxSearchInput.addEventListener('input', () => {
  clearTimeout(batchInboxSearchTimer);
  clearBatchInboxSearchButton.classList.toggle('hidden', !batchInboxSearchInput.value);
  if (!activeBatchInboxTokens.length) return;
  batchInboxSearchTimer = setTimeout(() => loadBatchInbox(), 350);
});

clearBatchInboxSearchButton.addEventListener('click', () => {
  batchInboxSearchInput.value = '';
  batchInboxSearchInput.dispatchEvent(new Event('input'));
  batchInboxSearchInput.focus();
});

refreshBatchInboxButton.addEventListener('click', () => loadBatchInbox());
batchInboxBackMailboxesButton.addEventListener('click', () => batchInboxWorkspace.classList.remove('show-messages', 'show-detail'));

reimportBatchInboxButton.addEventListener('click', () => {
  clearTimeout(batchInboxSearchTimer);
  batchInboxReimportTokensInput.value = activeBatchInboxTokens.join('\n');
  batchInboxReimportCount.textContent = String(activeBatchInboxTokens.length);
  batchInboxReimportError.textContent = '';
  batchInboxImportDialog.showModal();
  batchInboxReimportTokensInput.focus();
});

batchInboxReimportTokensInput.addEventListener('input', () => {
  batchInboxReimportCount.textContent = String(parseBatchInboxTokens(batchInboxReimportTokensInput.value).length);
  batchInboxReimportError.textContent = '';
});

closeBatchInboxImportButton.addEventListener('click', () => batchInboxImportDialog.close());
cancelBatchInboxImportButton.addEventListener('click', () => batchInboxImportDialog.close());
batchInboxImportDialog.addEventListener('click', (event) => {
  if (event.target === batchInboxImportDialog) batchInboxImportDialog.close();
});

batchInboxReimportForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const tokens = parseBatchInboxTokens(batchInboxReimportTokensInput.value);
  if (!tokens.length) return void (batchInboxReimportError.textContent = '请至少输入一个查询密钥');
  const button = batchInboxReimportForm.querySelector('[type="submit"]');
  const previousTokens = activeBatchInboxTokens;
  button.disabled = true;
  activeBatchInboxTokens = tokens;
  const loaded = await loadBatchInbox({ preserveSelection: true, errorBox: batchInboxReimportError });
  if (loaded) {
    batchInboxTokensInput.value = tokens.join('\n');
    batchInboxCount.textContent = String(tokens.length);
    batchInboxImportDialog.close();
  } else {
    activeBatchInboxTokens = previousTokens;
  }
  button.disabled = false;
});

totpQrUploadButton.addEventListener('click', () => totpQrFileInput.click());
totpQrFileInput.addEventListener('change', async () => {
  const file = totpQrFileInput.files[0];
  if (!file) return;
  const errorBox = totpSaveDialog.open ? totpSaveError : totpErrorBox;
  errorBox.textContent = '';
  totpQrUploadButton.disabled = true;
  try {
    totpSecretInput.value = await detectQrCode(file);
    showToast('二维码已识别');
    totpSecretInput.focus();
  } catch (error) {
    errorBox.textContent = error.message;
  } finally {
    totpQrUploadButton.disabled = false;
    totpQrFileInput.value = '';
  }
});

totpForm.addEventListener('submit', event => {
  event.preventDefault();
  handleTotp(false);
});
const secretField = totpSecretInput.closest('.field');
const secretSlot = document.createElement('div');
document.querySelector('#totp-save').addEventListener('click', () => {
  totpErrorBox.textContent = totpSaveError.textContent = '';
  if (totpSecretInput.value.trim()) {
    try {
      const parsed = parseTotpInput(totpSecretInput.value);
      totpIssuer.value = parsed.issuer;
      totpAccount.value = parsed.accountName;
    } catch (error) {
      totpErrorBox.textContent = error.message;
      totpSecretInput.focus();
      return;
    }
  } else {
    // Hold the original row height while the dialog borrows the empty input.
    secretSlot.style.height = secretField.offsetHeight + 'px';
    secretField.replaceWith(secretSlot);
    totpIssuer.parentElement.before(secretField);
  }
  totpSaveDialog.showModal();
});
document.querySelector('#totp-save-cancel').addEventListener('click', () => totpSaveDialog.close());
totpSaveDialog.addEventListener('cancel', event => {
  if (totpSaveForm.querySelector('[type="submit"]').disabled) event.preventDefault();
});
totpSaveDialog.addEventListener('close', () => {
  if (secretSlot.isConnected) secretSlot.replaceWith(secretField);
  totpSaveForm.reset();
});
totpSaveForm.addEventListener('submit', event => {
  event.preventDefault();
  handleTotp(true);
});

async function handleTotp(save) {
  const errorBox = save ? totpSaveError : totpErrorBox;
  errorBox.textContent = '';
  const form = save ? totpSaveForm : totpForm;
  if (form.querySelector('[type="submit"]').disabled) return;
  const buttons = form.querySelectorAll('button');
  for (const button of buttons) button.disabled = true;
  try {
    const parsed = parseTotpInput(totpSecretInput.value);
    const issuer = (save && totpIssuer.value.trim()) || parsed.issuer;
    const accountName = (save && totpAccount.value.trim()) || parsed.accountName;
    const {key, fingerprint} = await prepareLocalTotp(parsed.secret);
    const previous = [...activeTotps.values()].find(item => item.fingerprint === fingerprint);
    if (save) {
      await request('/api/query/totp', {save:true, secret:parsed.secret, issuer, accountName});
    }
    const id = previous?.id ?? String(++nextTotpId);
    activeTotps.set(id, {
      id, key, fingerprint, ...await localTotp(key),
      issuer:issuer || previous?.issuer, accountName:accountName || previous?.accountName,
      saved:save || Boolean(previous?.saved)
    });
    totpSecretInput.value = '';
    if (save) totpSaveDialog.close();
    renderTotps();
    if (save) showToast('2FA 已保存');
  } catch (error) {
    errorBox.textContent = error.message;
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}

const loadObserver = new IntersectionObserver((entries) => {
  const state = mailStates.all;
  if (entries[0]?.isIntersecting && state.cursor && !state.loading && mailState === state && inboxWorkspace.dataset.view === 'mail') {
    loadMessages({ state }).catch((error) => { mailListStatus.textContent = error.message; });
  }
}, { root: mailListPane, rootMargin: '160px' });
loadObserver.observe(mailLoadSentinel);

renderIcons();
