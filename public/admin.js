'use strict';

const state = { data: null, csrfToken: '', importPollTimer: null, activeSection: 'overview' };
const inbox = {
  accountId: '', selectedId: '', cursor: '', accountPage: 1, accounts: [],
  requests: {}, listKey: '', paged: false
};
const adminPagination = {
  accounts: { resource: 'accounts', page: 1, pageSize: 10, total: 0, totalPages: 1, rows: [] },
  aliases: { resource: 'aliases', page: 1, pageSize: 10, total: 0, totalPages: 1, rows: [] },
  totp: { resource: 'totp', page: 1, pageSize: 10, total: 0, totalPages: 1, rows: [] },
  unmatched: { resource: 'unmatched', page: 1, pageSize: 6, total: 0, totalPages: 1, rows: [] },
  overviewAudit: { resource: 'audit', page: 1, pageSize: 6, total: 0, totalPages: 1, rows: [] },
  securityAudit: { resource: 'security-audit', page: 1, pageSize: 10, total: 0, totalPages: 1, rows: [] }
};
const adminListTargets = Object.freeze({
  accounts: 'accounts-table',
  aliases: 'aliases-table',
  totp: 'totp-entries-table',
  unmatched: 'unmatched-table',
  overviewAudit: 'audit-table',
  securityAudit: 'security-audit-table'
});
const modalRoot = document.querySelector('#modal-root');
const toast = document.querySelector('#toast');

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]);
}

function formatDate(value) {
  return value ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' }).format(new Date(value)) : '暂无';
}

function formatFolders(folders) {
  return Array.isArray(folders) && folders.length ? folders.join(' / ') : 'INBOX';
}

function decodeIcloudRelayAddress(address) {
  const source = String(address || '').trim();
  const match = source.match(/^(.+)_at_(.+)_([a-z0-9]+)_([a-z0-9]+)@icloud\.com$/i);
  if (!match) return source;
  const localPart = match[1];
  const domain = match[2].replace(/_/g, '.');
  if (!localPart || !domain.includes('.') || !/^[a-z0-9.-]+$/i.test(domain)) return source;
  return `${localPart}@${domain}`;
}

function senderDisplayName(value) {
  const source = String(value || '').trim();
  if (!source) return '未知发件人';
  const namedAddress = source.match(/^\s*("(?:[^"\\]|\\.)*"|[^<]+?)\s*<\s*([^>]+)\s*>\s*$/);
  if (namedAddress) {
    const name = namedAddress[1]
      .trim()
      .replace(/^"|"$/g, '')
      .replace(/\\(["\\])/g, '$1')
      .trim();
    if (name) return name;
    const address = decodeIcloudRelayAddress(namedAddress[2]);
    return address.includes('@') ? address.split('@')[0].trim() : address;
  }
  const sender = decodeIcloudRelayAddress(source);
  return sender.includes('@') ? sender.split('@')[0].trim() : sender;
}

function formatCount(value) {
  return new Intl.NumberFormat('zh-CN').format(Number(value || 0));
}

function dailyChange(todayValue, yesterdayValue) {
  const today = Number(todayValue || 0);
  const yesterday = Number(yesterdayValue || 0);
  if (!yesterday) {
    return today
      ? { text: `↑ 今日新增 ${formatCount(today)}`, tone: 'up' }
      : { text: '今日暂无新增', tone: 'neutral' };
  }
  const change = ((today - yesterday) / yesterday) * 100;
  if (Math.abs(change) < 0.05) return { text: '与昨日持平', tone: 'neutral' };
  return {
    text: `${change > 0 ? '↑' : '↓'} ${Math.abs(change).toFixed(1)}% 较昨日`,
    tone: change > 0 ? 'up' : 'down'
  };
}

function toastMessage(message) {
  toast.textContent = message;
  toast.classList.remove('hidden');
  setTimeout(() => toast.classList.add('hidden'), 2200);
}

async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  if (state.csrfToken) headers['X-CSRF-Token'] = state.csrfToken;
  const response = await fetch(url, { ...options, headers, cache: 'no-store' });
  if (response.status === 401) {
    location.replace(state.data?.loginPath || location.pathname);
    throw new Error('登录已失效');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '操作失败');
  return data;
}

function empty(text) { return `<div class="empty">${escapeHtml(text)}</div>`; }

function table(headers, rows) {
  if (!rows.length) return empty('暂无记录');
  return `<table><thead><tr>${headers.map((header) => `<th>${header}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

function paginationPages(page, totalPages) {
  const pages = new Set([1, totalPages, page - 2, page - 1, page, page + 1, page + 2]);
  return [...pages].filter((value) => value >= 1 && value <= totalPages).sort((a, b) => a - b);
}

function renderPagination(targetId, key) {
  const target = document.querySelector(`#${targetId}`);
  if (!target) return;
  const pagination = adminPagination[key];
  if (!pagination.total) {
    target.innerHTML = '';
    target.classList.add('hidden');
    return;
  }
  const pages = paginationPages(pagination.page, pagination.totalPages);
  let previousPage = 0;
  const pageButtons = pages.map((page) => {
    const gap = previousPage && page - previousPage > 1 ? '<span class="pagination-ellipsis">…</span>' : '';
    previousPage = page;
    return `${gap}<button class="pagination-page${page === pagination.page ? ' active' : ''}" type="button" data-admin-pagination="${key}" data-admin-page="${page}" ${page === pagination.page ? 'aria-current="page"' : ''}>${page}</button>`;
  }).join('');
  const pageSizeOptions = [...new Set([pagination.pageSize, 10, 20, 50])]
    .sort((a, b) => a - b)
    .map((size) => `<option value="${size}" ${pagination.pageSize === size ? 'selected' : ''}>${size}</option>`)
    .join('');
  target.classList.remove('hidden');
  target.innerHTML = `<div class="pagination-meta"><span class="pagination-summary">共 <strong>${pagination.total}</strong> 条 · 第 <strong>${pagination.page}</strong> / ${pagination.totalPages} 页</span><label class="pagination-size"><span>每页</span><select data-admin-page-size="${key}">${pageSizeOptions}</select><span>条</span></label></div><div class="pagination-actions"><button class="btn btn-secondary btn-icon" type="button" data-admin-pagination="${key}" data-admin-page="1" title="首页" aria-label="首页" ${pagination.page <= 1 ? 'disabled' : ''}><i data-lucide="chevrons-left" class="icon"></i></button><button class="btn btn-secondary btn-icon" type="button" data-admin-pagination="${key}" data-admin-page="${pagination.page - 1}" title="上一页" aria-label="上一页" ${pagination.page <= 1 ? 'disabled' : ''}><i data-lucide="chevron-left" class="icon"></i></button><div class="pagination-pages">${pageButtons}</div><button class="btn btn-secondary btn-icon" type="button" data-admin-pagination="${key}" data-admin-page="${pagination.page + 1}" title="下一页" aria-label="下一页" ${pagination.page >= pagination.totalPages ? 'disabled' : ''}><i data-lucide="chevron-right" class="icon"></i></button><button class="btn btn-secondary btn-icon" type="button" data-admin-pagination="${key}" data-admin-page="${pagination.totalPages}" title="末页" aria-label="末页" ${pagination.page >= pagination.totalPages ? 'disabled' : ''}><i data-lucide="chevrons-right" class="icon"></i></button></div>`;
}

function labelTable(root) {
  const headers = Array.from(root.querySelectorAll('th'), th => th.textContent);
  root.querySelectorAll('tbody tr').forEach(row => {
    Array.from(row.cells).forEach((cell, i) => { cell.dataset.label = headers[i]; });
  });
}

function renderServerTable({ key, tableId, paginationId, headers, rowRenderer }) {
  const pagination = adminPagination[key];
  document.querySelector(`#${tableId}`).innerHTML = table(headers, pagination.rows.map(rowRenderer));
  const root = document.getElementById(tableId);
  labelTable(root);
  if (key === 'accounts' || key === 'aliases') bindBulk(root, key, pagination.rows);
  if (key === 'unmatched') root.querySelectorAll('[data-assign]').forEach((button,i) => {
    button.onclick = () => reviewUnmatched(pagination.rows[i]).catch(error => toastMessage(error.message));
  });
  renderPagination(paginationId, key);
}

function adminListParams(key) {
  const pagination = adminPagination[key];
  const params = new URLSearchParams({ page: String(pagination.page), pageSize: String(pagination.pageSize) });
  if (key === 'accounts') {
    params.set('keyword', document.querySelector('#account-search')?.value.trim() || '');
    params.set('status', document.querySelector('#account-status-filter').value);
  }
  if (key === 'aliases') {
    params.set('keyword', document.querySelector('#alias-search')?.value.trim() || '');
    params.set('accountId', document.querySelector('#alias-account-filter')?.value || '');
    params.set('status', document.querySelector('#alias-status-filter')?.value || '');
  }
  if (key === 'totp') params.set('keyword', document.querySelector('#totp-search')?.value.trim() || '');
  return params;
}

async function loadAdminList(key, options = {}) {
  const pagination = adminPagination[key];
  const tableTarget = document.querySelector(`#${adminListTargets[key]}`);
  if (!pagination || !tableTarget) return;
  const requestId = pagination.requestId = (pagination.requestId || 0) + 1;
  if (!options.silent) {
    tableTarget.classList.add('is-loading');
    tableTarget.setAttribute('aria-busy', 'true');
  }
  try {
    const data = await api(`/api/admin/lists/${pagination.resource}?${adminListParams(key)}`);
    if (requestId !== pagination.requestId) return;
    pagination.rows = data.rows;
    Object.assign(pagination, data.pagination);
    if (state.data) {
      if (key === 'accounts') state.data.accounts = pagination.rows;
      if (key === 'aliases') state.data.aliases = pagination.rows;
      if (key === 'totp') state.data.totpEntries = pagination.rows;
    }
    if (!options.deferRender) render();
  } finally {
    if (requestId === pagination.requestId) {
      tableTarget.classList.remove('is-loading');
      tableTarget.removeAttribute('aria-busy');
    }
  }
}

async function loadAllAdminLists() {
  await Promise.all(Object.keys(adminPagination).map((key) => loadAdminList(key, { silent: true, deferRender: true })));
}

function badge(status, enabled = true) {
  if (!enabled) return '<span class="badge off">已停用</span>';
  if (status === 'connecting') return '<span class="badge off">正在连接</span>';
  if (status === 'syncing') return '<span class="badge off">正在同步</span>';
  if (status === 'error') return '<span class="badge error">连接异常</span>';
  if (status === 'connected') return '<span class="badge">已连接</span>';
  return '<span class="badge off">等待同步</span>';
}

const auditActionLabels = Object.freeze({
  login_path_changed: '修改后台登录入口', login_path_reset: '恢复默认登录入口',
  provider_connected:'接入第三方 API', provider_edited:'编辑第三方 API', provider_tested:'测试第三方 API',
  provider_queued:'请求同步第三方 API', provider_revoked:'断开第三方 API', provider_switch:'切换第三方 API 模块',
  query_failed: '查询失败',
  query_success: '查询成功',
  query_message_success: '邮件正文查询成功',
  query_batch_failed: '批量查询失败',
  query_batch_success: '批量查询成功',
  totp_converted: '2FA 转换成功',
  totp_failed: '2FA 转换失败',
  login_failed: '登录失败',
  login_success: '登录成功',
  login_totp_failed: '登录动态验证码失败',
  login_totp_success: '登录动态验证码成功',
  mail_sync_requested: '已请求邮箱同步',
  session_revoked: '已退出指定会话',
  other_sessions_revoked: '已退出其他会话',
  mail_account_saved: '已保存母邮箱',
  mail_account_edited: '已编辑母邮箱',
  mail_account_secret_reveal_failed: '查看邮箱凭据失败',
  mail_account_secret_revealed: '已查看邮箱凭据',
  mail_account_toggled: '已切换母邮箱状态',
  mail_account_deleted: '已删除母邮箱',
  mail_accounts_imported: '已创建批量接入任务',
  mail_import_retried: '已重试导入失败项',
  admin_message_opened: '已查看聚合邮件正文',
  alias_created: '已创建邮箱',
  alias_edited: '已编辑邮箱',
  code_links_copy: '获取取码链接',
  code_links_export: '导出取码链接',
  code_links_revoke: '撤销取码链接',
  code_links_rotate: '重新生成取码链接',
  aliases_copy_requested: '已请求复制子邮箱',
  aliases_distributed: '标记已分发',
  aliases_undistributed: '取消分发',
  aliases_export_prepared: '已准备邮箱密钥导出',
  aliases_exported: '已导出邮箱密钥',
  aliases_imported: '已批量导入邮箱',
  alias_rebound: '已更换子邮箱绑定',
  mail_sync_completed: '收信同步完成',
  mail_sync_failed: '收信同步失败',
  mail_quarantine: '已隔离争议邮件',
  mail_assigned: '已核实邮件归属',
  system_settings: '已更新系统设置',
  release_check: '检查系统更新',
  alias_token_regenerated: '已重置查询密钥',
  alias_toggled: '已切换邮箱状态',
  alias_secrets_reveal_failed: '查看查询密钥失败',
  alias_secrets_revealed: '已查看查询密钥',
  totp_secret_reveal_failed: '查看 2FA 密钥失败',
  totp_secret_revealed: '已查看 2FA 密钥',
  totp_entry_edited: '已编辑 2FA 记录',
  totp_entry_deleted: '已删除 2FA 记录',
  alias_deleted: '已删除邮箱',
  totp_enabled: '已启用管理员 TOTP',
  password_changed: '已修改登录密码'
});

function auditActorLabel(actor) {
  const value = String(actor || '').trim();
  if (value === 'public') return '公开查询端';
  if (value === 'unknown') return '未知用户';
  if (value === 'admin-challenge') return '管理员二次验证';
  const userMatch = value.match(/^user:(\d+)$/);
  if (userMatch) return `管理员 #${userMatch[1]}`;
  const aliasMatch = value.match(/^alias:(\d+)$/);
  if (aliasMatch) return `邮箱 #${aliasMatch[1]}`;
  return value;
}

function auditActionLabel(action) {
  const value = String(action || '').trim();
  const apiAction = /^(query|manage)_(created|edit|renew|pause|resume|reset|revoked|switch)$/.exec(value);
  if (apiAction) {
    const verbs = {created:'创建', edit:'编辑',renew:'续期',pause:'暂停',resume:'恢复',reset:'重置',revoked:'撤销',switch:'切换'};
    return verbs[apiAction[2]] + (apiAction[1]==='query'?'查询':'管理') + (apiAction[2]==='switch'?' API 模块':' API 密钥');
  }
  if (value==='aliases_expiry') return '批量修改子邮箱密钥有效期';
  return auditActionLabels[value] || value || '系统操作';
}

function auditDetailLabel(detail) {
  const value = String(detail || '').trim();
  if (!value) return '—';
  const directLabels = {
    'invalid token format': '查询密钥格式无效',
    'unknown token': '查询密钥不存在',
    'invalid input': '输入无效'
  };
  if (directLabels[value]) return directLabels[value];
  const requestedMatch = value.match(/^requested=(\d+);invalid=(\d+)$/);
  if (requestedMatch) return `请求 ${requestedMatch[1]} 条，无效 ${requestedMatch[2]} 条`;
  const prepared = value.match(/^mode=(new|selected|undistributed|all);exported=(\d+);skipped=(\d+)$/);
  if (prepared) {
    const scope = {new:'新增', selected:'选中', undistributed:'未分发', all:'全部'}[prepared[1]];
    return `已准备导出${scope}邮箱 ${prepared[2]} 条，跳过 ${prepared[3]} 条`;
  }
  const exportedMatch = value.match(/^exported=(\d+);skipped=(\d+)$/);
  if (exportedMatch) return `导出 ${exportedMatch[1]} 条，跳过 ${exportedMatch[2]} 条`;
  const createdMatch = value.match(/^created=(\d+);skipped=(\d+)$/);
  if (createdMatch) return `创建 ${createdMatch[1]} 条，跳过 ${createdMatch[2]} 条`;
  return value;
}

function auditRecordDetail(row) {
  const target = String(row.target || '').trim();
  const detail = auditDetailLabel(row.detail);
  if (row.action === 'other_sessions_revoked' && /^\d+$/.test(String(row.detail || '').trim())) {
    return `共退出 ${String(row.detail).trim()} 个会话`;
  }
  if (target && detail !== '—') return `${target} · ${detail}`;
  return target || detail;
}

function mailErrorLabel(error) {
  const value = String(error || '').trim();
  if (!value) return '';
  if (/AUTHENTICATIONFAILED|authentication failed|invalid credentials|login failed/i.test(value)) {
    return '邮箱登录失败，请检查邮箱地址和应用专用密码';
  }
  if (/ETIMEDOUT|CONNECT_TIMEOUT|failed to establish connection in required time|timed out/i.test(value)) {
    return '连接邮箱服务器超时，请检查服务器出站网络和 TCP 993 端口';
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(value)) {
    return '无法解析邮箱服务器地址，请检查服务器 DNS';
  }
  if (/ECONNREFUSED/i.test(value)) return '邮箱服务器拒绝连接';
  if (/ECONNRESET|EPIPE/i.test(value)) return '与邮箱服务器的连接被中断';
  if (/certificate|TLS|handshake/i.test(value)) return '邮箱服务器 TLS 安全连接失败';
  return `邮箱同步失败：${value}`;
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

const mailProviderDetails = Object.freeze({
  api: { label:'自定义 API' },
  icloud: {
    label: 'iCloud',
    host: 'imap.mail.me.com:993',
    passwordLabel: 'Apple App 专用密码',
    passwordPlaceholder: 'xxxx-xxxx-xxxx-xxxx',
    help: '请在 Apple 账户中开启双重认证并创建 App 专用密码，不要填写 Apple ID 日常登录密码。'
  },
  gmail: {
    label: 'Gmail',
    host: 'imap.gmail.com:993',
    passwordLabel: 'Google 应用专用密码',
    passwordPlaceholder: '16 位应用专用密码',
    help: 'Google 账户需要开启两步验证并创建应用专用密码，同时确保该账户允许使用 IMAP。'
  },
  outlook: {
    label: 'Outlook',
    host: 'outlook.office365.com:993',
    passwordLabel: 'Outlook IMAP 授权密码',
    passwordPlaceholder: '密码或应用专用密码',
    help: '强制现代认证的 Microsoft 账户或企业租户需要 OAuth。可直接使用下方微软授权，无需填写密码。'
  }
});

function inferMailProvider(account = {}) {
  if (mailProviderDetails[account.provider]) return account.provider;
  if (account.host === 'imap.gmail.com') return 'gmail';
  if (account.host === 'outlook.office365.com' || account.host === 'imap-mail.outlook.com') return 'outlook';
  return 'icloud';
}

function mailProviderOptions(selected = 'icloud') {
  return Object.entries(mailProviderDetails).filter(([key])=>key!=='api').map(([value, detail]) =>
    `<option value="${value}" ${value === selected ? 'selected' : ''}>${detail.label}</option>`
  ).join('');
}

function updateMailProviderFields(prefix, options = {}) {
  const provider = document.querySelector(`#${prefix}-provider`).value;
  const detail = mailProviderDetails[provider];
  document.querySelector(`#${prefix}-password-label`).textContent = detail.passwordLabel;
  document.querySelector(`#${prefix}-password`).placeholder = options.keepPassword
    ? '留空表示不修改'
    : detail.passwordPlaceholder;
  document.querySelector(`#${prefix}-imap`).value = detail.host;
  const help = document.querySelector(`#${prefix}-help`);
  help.textContent = detail.help;
  if (provider==='outlook') {
    const button = document.createElement('button');
    button.className = 'btn btn-secondary';
    button.type = 'button';
    button.textContent = '使用 Microsoft 授权';
    button.onclick = () => {
      const email = document.querySelector(`#${prefix}-email`);
      if (email.reportValidity()) startMicrosoft(email.value,'imap');
    };
    help.append(' ',button);
  }
}

function sessionDevice(userAgent) {
  const value = String(userAgent || '未知设备');
  if (/iphone|ipad/i.test(value)) return 'Apple 移动设备';
  if (/android/i.test(value)) return 'Android 设备';
  if (/windows/i.test(value)) return 'Windows 浏览器';
  if (/macintosh|mac os/i.test(value)) return 'Mac 浏览器';
  if (/linux/i.test(value)) return 'Linux 浏览器';
  return value.slice(0, 70);
}

function renderMailTrend(days) {
  const target = document.querySelector('#mail-trend');
  const max = Math.max(...days.map((day) => day.count), 1);
  target.innerHTML = `<div class="trend-chart">${days.map((day) => `<div class="trend-column"><div class="trend-value">${day.count}</div><div class="trend-bar-track"><span></span></div><div class="trend-label">${escapeHtml(day.label)}</div></div>`).join('')}</div><div class="trend-caption"><span>最近 7 天共收取 <strong>${days.reduce((sum, day) => sum + day.count, 0)}</strong> 封邮件</span><span>仅统计当前可用记录</span></div>`;
  target.querySelectorAll('.trend-bar-track span').forEach((bar, i) => {
    bar.style.height = (days[i].count / max * 100) + '%';
  });
}

function setupLoginEntry() {
  const form = document.querySelector('#login-path-form');
  const input = form.querySelector('#entry-suffix');
  const submit = form.querySelector('[type=submit]');
  const feedback = form.querySelector('#entry-feedback');
  const address = form.querySelector('#entry-address');
  const defaultPath = '/admin/login';
  let current = '';
  let saving = false;
  const path = () => '/' + input.value.trim().replace(/^\//, '');
  const fullAddress = value => location.origin + value;
  function message(text, error = false) {
    feedback.textContent = text;
    feedback.classList.toggle('danger-text',error);
  }
  function preview() {
    const pending = path();
    const valid = pending===defaultPath || /^\/[a-zA-Z0-9_\-\p{Script=Han}]{1,64}$/u.test(pending);
    submit.disabled = !current || saving || !valid || pending===current;
    if (!valid) return message('请填写有效的单段后缀，无需输入域名。',true);
    message(pending===current ? '' : '保存后使用 '+fullAddress(pending));
  }
  function render(value) {
    if (!value || value===current) return;
    current = value;
    address.textContent = fullAddress(value);
    input.value = value.slice(1);
    preview();
  }
  input.oninput = preview;
  form.querySelector('#generate-entry').onclick = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    input.value = Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
    preview();
  };
  form.querySelector('#reset-entry').onclick = () => {
    input.value = defaultPath.slice(1);
    preview();
  };
  form.querySelector('#copy-entry').onclick = async () => {
    try {
      await navigator.clipboard.writeText(address.textContent);
      toastMessage('已复制当前登录地址');
    } catch { toastMessage('请手动复制当前地址'); }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const pending = path();
    if (!confirm('保存后旧入口会立即失效，当前页面将自动跳转到以下后台地址。\n\n'+fullAddress(pending)+'\n\n确认修改？')) return;
    saving = true;
    for (const control of form.elements) control.disabled = true;
    try {
      const {loginPath} = await api('/api/admin/login-path', {method:'PATCH',body:JSON.stringify({path:pending,previous:current})});
      location.replace(loginPath);
    } catch(error) {
      saving = false;
      for (const control of form.elements) control.disabled = false;
      submit.disabled = path()===current;
      message(error.message,true);
    }
  };
  return render;
}
const renderLoginEntry = setupLoginEntry();

function renderSecuritySummary(data) {
  const target = document.querySelector('#security-summary');
  if (!target) return;
  const otherSessions = data.sessions.filter((row) => !row.current).length;
  target.innerHTML = [
    ['shield-check', '管理员二次验证', data.admin.totpEnabled ? '已启用' : '未启用', data.admin.totpEnabled ? 'success' : 'warning'],
    ['clock-3', '会话有效期', '12 小时', 'blue'],
    ['lock-keyhole', '失败登录保护', '15 分钟窗口', 'danger'],
    ['monitor-smartphone', '其他登录设备', `${otherSessions} 个`, otherSessions ? 'warning' : 'success']
  ].map(([icon, label, value, tone]) => `<div class="security-summary-card tone-${tone}"><span class="summary-icon"><i data-lucide="${icon}"></i></span><div><span>${label}</span><strong>${value}</strong></div></div>`).join('');
}

function renderAliasFilters(data) {
  const select = document.querySelector('#alias-account-filter');
  if (!select) return;
  const selected = select.value;
  select.innerHTML = `<option value="">全部母邮箱</option>${data.accountOptions.map((row) => `<option value="${row.id}">${escapeHtml(row.email)}</option>`).join('')}`;
  select.value = selected;
}

function render() {
  const data = state.data;
  renderNotices(data);
  const metrics = data.metrics || {};
  document.querySelector('#admin-email').textContent = data.admin.email;
  const mailChange = dailyChange(metrics.mail_received_today, metrics.mail_received_yesterday);
  const codeChange = dailyChange(metrics.codes_extracted_today, metrics.codes_extracted_yesterday);
  const aliasesCreatedLast7Days = Number(metrics.aliases_created_last_7_days || 0);
  const totpCreatedToday = Number(metrics.totp_created_today || 0);
  document.querySelector('#stats').innerHTML = [
    ['📨', '今日收信', metrics.mail_received_today, mailChange.text, mailChange.tone, 'primary', 'messages'],
    ['📬', '活跃邮箱', metrics.active_aliases, aliasesCreatedLast7Days ? `↑ 近 7 日新增 ${formatCount(aliasesCreatedLast7Days)}` : '近 7 日暂无新增', aliasesCreatedLast7Days ? 'up' : 'neutral', 'blue', 'enabled-aliases'],
    ['🔢', '验证码提取', metrics.codes_extracted_today, codeChange.text, codeChange.tone, 'green', 'code-messages'],
    ['🔐', '2FA 账号', metrics.totp_accounts, totpCreatedToday ? `↑ 今日新增 ${formatCount(totpCreatedToday)}` : '今日暂无新增', totpCreatedToday ? 'up' : 'neutral', 'orange', 'totp-entries']
  ].map(([icon, label, value, detail, detailTone, tone, action]) => `<button type="button" class="stat overview-stat tone-${tone}" data-overview-action="${action}" aria-label="${label}，点击查看详情"><div class="stat-head"><div><div class="stat-label">${label}</div><div class="stat-value">${formatCount(value)}</div></div><span class="stat-icon" aria-hidden="true">${icon}</span></div><div class="stat-footer"><span class="stat-change ${detailTone}">${escapeHtml(detail)}</span></div></button>`).join('');

  const worker = data.runtime.find((row) => row.service === 'worker');
  const workerFresh = Boolean(worker?.fresh && worker.status !== 'error');
  document.querySelector('#runtime-summary').textContent = workerFresh ? (data.metrics.errors ? `${data.metrics.errors} 个母邮箱连接异常` : '所有核心服务正常') : '邮件 Worker 需要检查';
  document.querySelector('#runtime-status').innerHTML = [
    ['server', 'Web 服务', true, '后台接口已连接'],
    ['database', 'PostgreSQL', true, '数据库查询正常'],
    ['radio-tower', '邮件 Worker', workerFresh, workerFresh ? `最近心跳 ${formatDate(worker.heartbeat_at)}` : '未检测到近期心跳']
  ].map(([icon, label, healthy, detail]) => `<div class="status-item"><span class="status-service-icon"><i data-lucide="${icon}"></i></span><div><strong><span class="status-dot${healthy ? '' : ' warn'}"></span>${label}</strong><span class="muted">${escapeHtml(detail)}</span></div><span class="badge${healthy ? '' : ' error'}">${healthy ? '正常' : '注意'}</span></div>`).join('');

  renderMailTrend(data.trend);
  renderLoginEntry(data.loginPath);
  renderSecuritySummary(data);
  renderAliasFilters(data);
  document.querySelector('#account-count').textContent = `${adminPagination.accounts.total} 个母邮箱`;
  document.querySelector('#alias-count').textContent = `${adminPagination.aliases.total} 条`;
  document.querySelector('#totp-count').textContent = `${adminPagination.totp.total} 条`;
  document.querySelector('#alias-stats').innerHTML = [
    ['layers-3', '子邮箱总数', metrics.total_aliases, 'primary'],
    ['circle-check-big', '已启用', metrics.active_aliases, 'green'],
    ['circle-pause', '已停用', metrics.disabled_aliases, 'orange'],
    ['key-round', '可恢复密钥', metrics.recoverable_aliases, 'blue']
  ].map(([icon, label, value, tone]) => `<div class="compact-stat tone-${tone}"><span><i data-lucide="${icon}"></i>${label}</span><strong>${value}</strong></div>`).join('');

  const recentRows = data.recent.slice(0, 10).map((row) => `<tr><td>${escapeHtml(row.address || '未匹配')}</td><td>${escapeHtml(formatFolders(row.mailbox_paths))}</td><td>${escapeHtml(senderDisplayName(row.sender))}</td><td>${escapeHtml(row.subject)}</td><td>${formatDate(row.received_at)}</td></tr>`);
  document.querySelector('#overview-recent').innerHTML = table(['邮箱', '文件夹', '发件人', '主题', '收到时间'], recentRows);
  renderServerTable({ key: 'unmatched', tableId: 'unmatched-table', paginationId: 'unmatched-pagination', headers: ['文件夹', '发件人', '主题', '收到时间', '操作'], rowRenderer: (row) => `<tr><td>${escapeHtml(formatFolders(row.mailbox_paths))}</td><td>${escapeHtml(senderDisplayName(row.sender))}</td><td>${escapeHtml(row.subject)}</td><td>${formatDate(row.received_at)}</td><td><button class="btn btn-secondary" data-assign>核实归属</button></td></tr>` });
  renderServerTable({ key: 'overviewAudit', tableId: 'audit-table', paginationId: 'overview-audit-pagination', headers: ['操作者', '操作', '对象/详情', '时间'], rowRenderer: (row) => `<tr><td>${escapeHtml(auditActorLabel(row.actor))}</td><td>${escapeHtml(auditActionLabel(row.action))}</td><td>${escapeHtml(auditRecordDetail(row))}</td><td>${formatDate(row.created_at)}</td></tr>` });
  renderServerTable({ key: 'securityAudit', tableId: 'security-audit-table', paginationId: 'security-audit-pagination', headers: ['操作者', '操作', '对象/详情', '时间'], rowRenderer: (row) => `<tr><td>${escapeHtml(auditActorLabel(row.actor))}</td><td>${escapeHtml(auditActionLabel(row.action))}</td><td>${escapeHtml(auditRecordDetail(row))}</td><td>${formatDate(row.created_at)}</td></tr>` });
  renderServerTable({ key: 'accounts', tableId: 'accounts-table', paginationId: 'accounts-pagination', headers: ['母邮箱地址', '服务商', '连接服务器', '状态', '最后同步', '操作'], rowRenderer: (row) => `<tr><td><div class="table-primary"><span class="provider-mark tone-${inferMailProvider(row)}"><i data-lucide="mail"></i></span><div><strong>${escapeHtml(row.email)}</strong>${row.last_error ? `<small class="danger-text">${escapeHtml(mailErrorLabel(row.last_error))}</small>` : '<small>'+escapeHtml(row.account_label || (row.provider==='api' ? 'API 专用账户' : row.oauth ? 'Microsoft OAuth' : 'IMAP 接收账户'))+'</small>'}</div></div></td><td>${escapeHtml(mailProviderDetails[inferMailProvider(row)].label)}</td><td><span class="mono-value">${row.provider==='api' ? '第三方 API' : escapeHtml(row.host)+':'+row.port}</span></td><td>${row.pending_auth ? '<span class="badge">待授权</span>' : badge(row.status, row.enabled)}</td><td>${formatDate(row.last_synced_at)}${row.last_checked_at ? '<br><small>检查于 '+formatDate(row.last_checked_at)+'</small>' : ''}${row.next_retry_at ? '<br><small>重试于 ' + formatDate(row.next_retry_at) + '</small>' : row.sync_requested_at ? '<br><small class="muted">已加入优先同步队列</small>' : ''}</td><td><div class="actions">${row.provider==='api' ? '<button class="btn btn-secondary" data-source-list>管理来源</button>' : `<button class="btn btn-secondary btn-icon" title="编辑母邮箱" aria-label="编辑母邮箱" data-account-edit="${row.id}"><i data-lucide="pencil" class="icon"></i></button>${row.pending_auth || row.oauth ? '' : `<button class="btn btn-secondary" data-account-secrets="${row.id}"><i data-lucide="eye" class="icon"></i><span>查看凭据</span></button>`}<button class="btn btn-secondary btn-icon" title="请求同步" aria-label="请求同步" data-account-sync="${row.id}" ${row.enabled ? '' : 'disabled'}><i data-lucide="refresh-cw" class="icon"></i></button><button class="btn btn-secondary" data-backfill="${row.id}" ${row.enabled ? '' : 'disabled'}>补收</button>`}<button class="btn btn-secondary" data-account-toggle="${row.id}" ${row.pending_auth ? 'disabled' : ''}>${row.enabled ? '暂停' : '启用'}</button><button class="btn btn-secondary" data-more="accounts" data-row="${row.id}">更多</button></div></td></tr>` });
  renderServerTable({
    key: 'aliases', tableId: 'aliases-table', paginationId: 'aliases-pagination',
    headers: ['子邮箱地址', '备注', '查询密钥', '状态', '分发记录', '最近收信', '操作'],
    rowRenderer: row => `<tr>
      <td><div class="table-primary"><span class="alias-mark" aria-hidden="true">📬</span>
        <div><strong title="${escapeHtml(row.address)}">${escapeHtml(row.address)}</strong><small>${escapeHtml(row.mail_account_email || '未关联母邮箱')}</small></div></div></td>
      <td><span class="alias-note" title="${escapeHtml(row.label)}">${escapeHtml(row.label || '—')}</span></td>
      <td><div class="alias-meta"><span class="mono-value">末六位 ${escapeHtml(row.token_hint || '-')}</span>
        <small title="${row.exported_at ? formatDate(row.exported_at) : ''}">${row.exported_at ? '已导出' : '未导出'}</small>
        ${row.has_code_link ? '<small title="在更多操作中撤销">已生成取码链接</small>' : ''}
        ${row.token_recoverable ? '' : '<small class="danger-text">旧密钥不可恢复</small>'}</div></td>
      <td>${aliasStatus(row)}</td>
      <td>${aliasDistribution(row)}</td>
      <td>${formatDate(row.last_received_at)}</td>
      <td><div class="actions">
        <button class="btn btn-secondary btn-icon" data-alias-edit="${row.id}" title="编辑子邮箱" aria-label="编辑子邮箱"><i data-lucide="pencil" class="icon"></i></button>
        <div class="alias-copy-group">
          <button class="btn btn-secondary" data-copy-alias="${row.id}" title="复制邮箱和密钥"><i data-lucide="copy" class="icon"></i>复制</button>
          <button class="btn btn-secondary" data-copy-options="${row.id}" aria-label="选择复制格式" aria-expanded="false" aria-controls="alias-copy-options"><i data-lucide="chevron-down" class="icon"></i></button>
        </div>
        <button class="btn btn-secondary" data-alias-secrets="${row.id}"><i data-lucide="eye" class="icon"></i><span>查看密钥</span></button>
        <button class="btn btn-secondary" data-alias-toggle="${row.id}">${row.enabled ? '停用' : '启用'}</button>
        <button class="btn btn-secondary" data-more="aliases" data-row="${row.id}">更多</button>
      </div></td>
    </tr>`
  });
  renderServerTable({ key: 'totp', tableId: 'totp-entries-table', paginationId: 'totp-pagination', headers: ['平台', '账号', '密钥提示', '来源', '最近使用', '操作'], rowRenderer: (row) => `<tr><td><div class="admin-totp-platform">${renderTotpAvatar(row.issuer)}<strong>${escapeHtml(row.issuer || '未命名平台')}</strong></div></td><td>${escapeHtml(row.account_name || '-')}</td><td>末四位 ${escapeHtml(row.secret_hint || '-')}</td><td>${row.legacy_alias_address ? `由旧配置迁移<br><small class="muted">${escapeHtml(row.legacy_alias_address)}</small>` : '前端直接添加'}</td><td>${formatDate(row.last_used_at || row.created_at)}</td><td><div class="actions"><button class="btn btn-secondary btn-icon" data-totp-edit="${row.id}" title="编辑 2FA 备注" aria-label="编辑 2FA 备注"><i data-lucide="pencil" class="icon"></i></button><button class="btn btn-secondary" data-totp-secrets="${row.id}"><i data-lucide="eye" class="icon"></i><span>查看密钥与验证码</span></button><button class="btn btn-danger btn-icon" title="删除 2FA" aria-label="删除 2FA" data-totp-delete="${row.id}"><i data-lucide="trash-2" class="icon"></i></button></div></td></tr>` });
  document.querySelector('#sessions-table').innerHTML = table(['设备', '登录时间', '过期时间', '状态', '操作'], data.sessions.map((row) => `<tr><td><strong>${escapeHtml(sessionDevice(row.user_agent))}</strong></td><td>${formatDate(row.created_at)}</td><td>${formatDate(row.expires_at)}</td><td>${row.current ? '<span class="badge">当前会话</span>' : '<span class="badge off">其他会话</span>'}</td><td>${row.current ? '<span class="muted">正在使用</span>' : `<button class="btn btn-danger" data-session-revoke="${row.session_id}">退出此设备</button>`}</td></tr>`));

  document.querySelector('#totp-status').textContent = data.admin.totpEnabled ? 'TOTP 动态验证码已启用，管理员登录需要密码和六位动态码。' : 'TOTP 尚未启用，管理员登录目前只使用密码。';
  document.querySelector('#setup-totp').classList.toggle('hidden', data.admin.totpEnabled);
  bindRowActions();
  bindPaginationActions();
  lucide.createIcons();
}

function bindPaginationActions() {
  document.querySelectorAll('[data-admin-pagination][data-admin-page]').forEach((button) => button.addEventListener('click', () => {
    const pagination = adminPagination[button.dataset.adminPagination];
    const nextPage = Number.parseInt(button.dataset.adminPage, 10);
    if (!pagination || !Number.isSafeInteger(nextPage) || nextPage < 1 || nextPage === pagination.page) return;
    pagination.page = nextPage;
    loadAdminList(button.dataset.adminPagination).catch((error) => toastMessage(error.message));
  }));
  document.querySelectorAll('[data-admin-page-size]').forEach((select) => select.addEventListener('change', () => {
    const pagination = adminPagination[select.dataset.adminPageSize];
    if (!pagination) return;
    pagination.pageSize = Number.parseInt(select.value, 10) || 10;
    pagination.page = 1;
    loadAdminList(select.dataset.adminPageSize).catch((error) => toastMessage(error.message));
  }));
}

// Each pane accepts only its newest response, even if a previous fetch already completed.
async function requestInbox(pane, url) {
  inbox.requests[pane]?.abort();
  const controller = new AbortController();
  inbox.requests[pane] = controller;
  try {
    const data = await api(url, { signal: controller.signal });
    return controller.signal.aborted ? null : data;
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    return null;
  } finally {
    if (inbox.requests[pane] === controller) delete inbox.requests[pane];
  }
}

function selectInboxRow(container, button) {
  const previous = container.querySelector('.active');
  if (previous === button) return;
  previous?.classList.remove('active');
  previous?.setAttribute('aria-pressed', 'false');
  button?.classList.add('active');
  button?.setAttribute('aria-pressed', 'true');
}

function clearInboxDetail() {
  inbox.requests.detail?.abort();
  inbox.selectedId = '';
  const detail = document.querySelector('#inbox-message-detail');
  detail.replaceChildren(inbox.emptyDetail.cloneNode(true));
  detail.scrollTop = 0;
}

function renderInboxMailboxes(accounts) {
  const tree = document.querySelector('#mailbox-tree');
  if (!tree) return;
  tree.innerHTML = accounts.map((account) => `<button class="mailbox-account" aria-pressed="false" type="button" data-inbox-account="${account.id}"><span class="mailbox-account-main"><i data-lucide="inbox" class="icon"></i><strong>${escapeHtml(account.email)}</strong></span><span class="mailbox-account-meta"><span class="badge ${account.enabled ? '' : 'off'}">${escapeHtml(!account.enabled ? '已停用' : account.provider==='api' && account.last_error ? '同步失败' : account.sync_status === 'completed' ? '同步完成' : account.provider==='api' ? '等待同步' : account.sync_status === 'syncing' ? '正在同步' : account.sync_status === 'connecting' ? '正在连接' : account.verification_status === 'login_failed' ? '登录失败' : '等待验证')}</span><small>${account.alias_count} 个邮箱 · ${account.message_count} 封</small></span></button>`).join('') || empty('暂无邮箱');
  const pane = tree.closest('.inbox-mailboxes');
  selectInboxRow(pane, pane.querySelector(`[data-inbox-account="${inbox.accountId}"]`));
  lucide.createIcons();
}

async function loadInboxMailboxes(append = false) {
  if (append && inbox.requests.accounts) return;
  const page = append ? inbox.accountPage + 1 : 1;
  const keyword = document.querySelector('#message-search').value.trim();
  const data = await requestInbox('accounts', `/api/admin/mailbox-tree?keyword=${encodeURIComponent(keyword)}&page=${page}&limit=20`);
  if (!data) return;
  inbox.accountPage = page;
  document.querySelector('#load-more-mailboxes').classList.toggle('hidden', !data.pagination.hasMore);
  const accounts = append ? inbox.accounts.concat(data.accounts) : data.accounts;
  if (inbox.accounts.length && JSON.stringify(accounts) === JSON.stringify(inbox.accounts)) return;
  inbox.accounts = accounts;
  renderInboxMailboxes(accounts);
}

function renderInboxMessages(messages, append = false) {
  const list = document.querySelector('#inbox-message-list');
  if (!list) return;
  const markup = messages.map((message) => `<button class="inbox-message" aria-pressed="false" type="button" data-inbox-message="${message.id}"><div class="inbox-message-head"><strong>${escapeHtml(senderDisplayName(message.sender))}</strong><time>${escapeHtml(formatDate(message.receivedAt))}</time></div><h3>${escapeHtml(message.subject || '无主题')}</h3><p>${escapeHtml(message.bodyPreview || '无邮件摘要')}</p><div class="inbox-message-foot"><span>${escapeHtml(message.mailbox)} · ${escapeHtml(formatFolders(message.folders))}</span></div></button>`).join('');
  if (!append) list.innerHTML = markup || empty('暂无邮件'); else list.insertAdjacentHTML('beforeend', markup);
  if (!append && inbox.selectedId) {
    const selected = list.querySelector(`[data-inbox-message="${inbox.selectedId}"]`);
    if (selected) selectInboxRow(list, selected);
    else clearInboxDetail();
  }
}

async function loadInboxMessages(append = false) {
  if (append && (!inbox.cursor || inbox.requests.messages)) return;
  const list = document.querySelector('#inbox-message-list');
  const more = document.querySelector('#load-more-messages');
  const params = new URLSearchParams({ limit: '40' });
  if (inbox.accountId) params.set('mailAccountId', inbox.accountId);
  const keyword = document.querySelector('#message-search').value.trim();
  if (keyword) params.set('keyword', keyword);
  if (document.querySelector('#message-code-only').checked) params.set('status', 'code');
  const key = params.toString();
  if (key !== inbox.listKey) {
    append = false;
    inbox.listKey = key;
    inbox.cursor = '';
    inbox.paged = false;
    inbox.firstPage = null;
    clearInboxDetail();
    list.innerHTML = empty('正在加载邮件');
    list.parentElement.scrollTop = 0;
    more.classList.add('hidden');
  }
  if (append) params.set('cursor', inbox.cursor);
  try {
    const data = await requestInbox('messages', `/api/admin/messages?${params}`);
    if (!data) return;
    const snapshot = append ? null : JSON.stringify(data);
    if (!append && !inbox.paged && inbox.firstPage === snapshot) return;
    renderInboxMessages(data.messages, append);
    inbox.paged = append;
    if (!append) inbox.firstPage = snapshot;
    inbox.cursor = data.nextCursor || '';
    more.classList.toggle('hidden', !inbox.cursor);
  } catch (error) {
    if (!inbox.firstPage) {
      list.innerHTML = empty('邮件加载失败，请重新选择邮箱');
      inbox.listKey = '';
    }
    throw error;
  }
}

function loadInbox() {
  clearTimeout(inbox.searchTimer);
  inbox.searchTimer = null;
  return Promise.all([loadInboxMailboxes(), loadInboxMessages()]);
}

async function openInboxMessage(button) {
  const id = button.dataset.inboxMessage;
  const mobile = matchMedia('(max-width: 900px)').matches;
  const detail = document.querySelector('#inbox-message-detail');
  if (!mobile && id === inbox.selectedId && (inbox.requests.detail || detail.querySelector('.inbox-body'))) return;
  inbox.selectedId = id;
  selectInboxRow(button.parentElement, button);
  detail.scrollTop = 0;
  detail.innerHTML = empty('正在加载邮件正文');
  if (mobile) openModal('邮件详情', detail.innerHTML);
  const modalBody = mobile ? modalRoot.querySelector('.modal-body') : null;
  let data;
  try {
    data = await requestInbox('detail', `/api/admin/messages/${id}`);
    if (!data) return;
  } catch (error) {
    detail.innerHTML = empty(error.message);
    if (modalBody) modalBody.innerHTML = detail.innerHTML;
    return;
  }
  const message = data.message;
  detail.innerHTML = `<header class="inbox-detail-head"><div><span class="card-kicker">邮件详情</span><h2>${escapeHtml(message.subject || '无主题')}</h2></div><span class="badge">${escapeHtml(message.mailbox)}</span></header><dl class="inbox-detail-meta"><div><dt>发件人</dt><dd>${escapeHtml(senderDisplayName(message.sender))}</dd></div><div><dt>收件人</dt><dd>${escapeHtml(message.recipients || '未知')}</dd></div><div><dt>所在文件夹</dt><dd>${escapeHtml(formatFolders(message.folders))}</dd></div><div><dt>收到时间</dt><dd>${escapeHtml(formatDate(message.receivedAt))}</dd></div></dl><div class="inbox-body-label">${message.truncated ? '邮件较大，仅显示已保存的部分' : '邮件信息'}</div><pre class="inbox-body">${escapeHtml(message.body || '这封邮件没有可显示的邮件信息。')}</pre>`;
  if (modalBody) modalBody.innerHTML = detail.innerHTML;
}

async function loadState() {
  state.data = await api('/api/admin/state');
  state.csrfToken = state.data.csrfToken;
  state.data.accounts = adminPagination.accounts.rows;
  state.data.aliases = adminPagination.aliases.rows;
  state.data.totpEntries = adminPagination.totp.rows;
  await loadAllAdminLists();
  render();
  if (state.activeSection.startsWith('api-')) await loadIntegration(state.activeSection.slice(4));
  if (document.querySelector('#messages')?.classList.contains('active')) await loadInbox();
}

function openModal(title, body) {
  toast.classList.add('hidden');
  modalRoot.innerHTML = `<div class="modal-backdrop"><section class="modal" role="dialog" aria-modal="true" aria-labelledby="admin-modal-title"><header class="modal-head"><h2 id="admin-modal-title">${escapeHtml(title)}</h2><button class="btn btn-icon modal-close" data-close title="关闭" aria-label="关闭"><i data-lucide="x" class="icon"></i></button></header><div class="modal-body">${body}</div></section></div>`;
  modalRoot.querySelector('[data-close]').addEventListener('click', closeModal);
  modalRoot.querySelector('.modal-backdrop').addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeModal();
  });
  document.body.classList.add('modal-open');
  lucide.createIcons();
}
function closeModal() {
  if (modalRoot.querySelector('.modal[aria-busy=true]')) return;
  clearTimeout(state.importPollTimer);
  modalRoot.innerHTML = '';
  document.body.classList.remove('modal-open');
}

function parseAccountImportText(value) {
  return String(value || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line, index) => {
    const columns = line.split(',').map((part) => part.trim());
    if (index === 0 && columns[0]?.toLowerCase() === 'email') return null;
    return { email: columns[0] || '', provider: columns[1] || '', password: columns.slice(2).join(',') };
  }).filter(Boolean);
}

function importStatusLabel(status) {
  const labels = {
    waiting: '等待处理', retry_wait: '等待重试', validating: '正在验证', syncing: '首次同步中',
    completed: '已完成', format_error: '格式错误', duplicate: '重复邮箱',
    login_failed: '登录失败', timeout: '连接超时', failed: '处理失败'
  };
  return labels[status] || status;
}

function renderImportProgress(data) {
  const progress = document.querySelector('#account-import-progress');
  if (!progress) return;
  progress.innerHTML = `<div class="import-summary">
    <div><span>总计</span><strong>${data.total}</strong></div><div><span>等待</span><strong>${data.waiting}</strong></div>
    <div><span>验证中</span><strong>${data.validating}</strong></div><div><span>同步中</span><strong>${data.syncing}</strong></div>
    <div><span>已完成</span><strong>${data.succeeded}</strong></div><div><span>失败</span><strong>${data.failed}</strong></div>
  </div><div class="import-items">${data.items.map((item) => `<div class="import-item"><div><strong>${escapeHtml(item.email || '无效邮箱')}</strong><small>${escapeHtml(item.provider)}</small></div><span class="badge${['completed'].includes(item.status) ? '' : ['format_error', 'duplicate', 'login_failed', 'timeout', 'failed'].includes(item.status) ? ' error' : ' off'}">${escapeHtml(importStatusLabel(item.status))}</span>${item.failureReason ? `<p>${escapeHtml(item.failureReason)}</p>` : ''}</div>`).join('')}</div>
  ${data.retryable ? '<div class="form-actions"><button id="retry-account-import" class="btn btn-secondary" type="button"><i data-lucide="rotate-ccw" class="icon"></i><span>仅重试失败项</span></button></div>' : ''}`;
  const retryButton = document.querySelector('#retry-account-import');
  if (retryButton) retryButton.addEventListener('click', async () => {
    retryButton.disabled = true;
    try {
      await api(`/api/admin/mail-import-jobs/${data.id}/retry`, { method: 'POST' });
      await pollImportJob(data.id);
    } catch (error) {
      document.querySelector('#modal-error').textContent = error.message;
      retryButton.disabled = false;
    }
  });
  lucide.createIcons();
}

async function pollImportJob(jobId) {
  clearTimeout(state.importPollTimer);
  const data = await api(`/api/admin/mail-import-jobs/${jobId}`);
  renderImportProgress(data);
  if (['queued', 'processing'].includes(data.status)) {
    state.importPollTimer = setTimeout(() => pollImportJob(jobId).catch((error) => {
      const box = document.querySelector('#modal-error');
      if (box) box.textContent = error.message;
    }), 3000);
  } else {
    await loadState();
  }
}

function showSecret(token) {
  openModal('查询密钥已生成', `<p>密钥已使用主密钥加密保存。登录后可在子邮箱列表点击「查看密钥」再次查看。</p><div id="generated-token" class="secret-box">${escapeHtml(token)}</div><div class="form-actions"><button id="copy-secret" class="btn btn-primary"><i data-lucide="copy" class="icon"></i><span>复制密钥</span></button></div>`);
  document.querySelector('#copy-secret').addEventListener('click', async () => {
    await navigator.clipboard.writeText(token);
    toastMessage('查询密钥已复制');
  });
  lucide.createIcons();
}

function bindRowActions() {
  document.querySelectorAll('[data-source-list]').forEach(button=>button.onclick=()=>activateAdminSection('api-provider'));
  document.querySelectorAll('[data-account-edit]').forEach((button) => button.addEventListener('click', () => openAccountEditor(button.dataset.accountEdit)));
  document.querySelectorAll('[data-account-secrets]').forEach((button) => button.addEventListener('click', () =>
    openSecretModal(`/api/admin/mail-account/${button.dataset.accountSecrets}/secrets`, renderAccountSecrets)));
  document.querySelectorAll('[data-account-sync]').forEach((button) => button.addEventListener('click', async () => {
    await api(`/api/admin/mail-account/${button.dataset.accountSync}/sync`, { method: 'POST' });
    await loadState(); toastMessage('已加入下一轮优先同步');
  }));
  document.querySelectorAll('[data-backfill]').forEach(button => button.addEventListener('click', async () => {
    const max = state.data.mailRetentionDays;
    const value = prompt(`补收最近几天的邮件？请输入 1 至 ${max} 之间的整数。`, String(max));
    if (value === null) return;
    const days = Number(value);
    if (!Number.isInteger(days) || days < 1 || days > max) return toastMessage('补收天数无效');
    await api(`/api/admin/mail-account/${button.dataset.backfill}/sync`, { method: 'POST', body: JSON.stringify({ days }) });
    await loadState();
    toastMessage('已加入补收队列');
  }));
  document.querySelectorAll('[data-account-toggle]').forEach((button) => button.addEventListener('click', async () => {
    await api(`/api/admin/mail-account/${button.dataset.accountToggle}/toggle`, { method: 'POST' }); await loadState();
  }));
  document.querySelectorAll('[data-more]').forEach(button => button.onclick = () => {
    const { more, row: id } = button.dataset;
    const row = adminPagination[more].rows.find(item => String(item.id) === id);
    const alias = more === 'aliases';
    const name = row.address || row.email;
    const codeLinks = alias ? `<p class="muted">${row.has_code_link?'已生成取码链接，可在「复制」菜单再次复制。':'在「复制」菜单选择「取码链接」即可生成。'}链接持有人可查看当前和后续有效验证码。</p>
      <button class="btn btn-secondary" data-export-one>导出</button>
      <button class="btn btn-secondary" data-rotate-link>重新生成取码链接</button>
      ${row.has_code_link ? '<button class="btn btn-secondary" data-revoke-link>撤销取码链接</button>' : ''}` : '';
    openModal('更多操作', `<p>${escapeHtml(name)}</p>${codeLinks}<div class="form-actions">${alias ? '<button class="btn btn-secondary" data-reset>重置密钥</button>' : ''}<button class="btn btn-danger" data-delete>删除${alias ? '子' : '母'}邮箱</button></div>`);
    const revoke = modalRoot.querySelector('[data-revoke-link]');
    if (revoke) revoke.onclick = () => changeCodeLinks([row],revoke,'revoke');
    if (alias) {
      modalRoot.querySelector('[data-export-one]').onclick=()=>exportAliases('selected',[row]);
      const rotate=modalRoot.querySelector('[data-rotate-link]');
      rotate.onclick=()=>changeCodeLinks([row],rotate,'rotate');
    }
    const base = '/api/admin/' + (alias ? 'aliases' : 'mail-account') + '/' + id;
    if (alias) modalRoot.querySelector('[data-reset]').onclick = async () => {
      if (!confirm(`确认重置 ${name} 的密钥？旧密钥和取码链接将立即失效。`)) return;
      try {
        const data = await api(base + '/regenerate', { method:'POST' });
        await loadState();
        showSecret(data.token);
      } catch (error) { toastMessage(error.message); }
    };
    modalRoot.querySelector('[data-delete]').onclick = async () => {
      if (!confirm(`确认删除 ${name}？${alias ? '旧密钥和取码链接失效，历史邮件将解除绑定。' : '所有关联子邮箱和邮件将被删除。'}`)) return;
      try {
        await api(base, {method:'DELETE'});
        if (alias) selectedAliases.delete(String(id));
        closeModal();
        await loadState();
      } catch (error) { toastMessage(error.message); }
    };
  });
  document.querySelectorAll('[data-alias-edit]').forEach((button) => button.addEventListener('click', () => openAliasEditor(button.dataset.aliasEdit)));
  document.querySelectorAll('[data-alias-secrets]').forEach((button) => button.addEventListener('click', () =>
    openSecretModal(`/api/admin/aliases/${button.dataset.aliasSecrets}/secrets`, renderAliasSecrets)));
  document.querySelectorAll('[data-totp-secrets]').forEach((button) => button.addEventListener('click', () =>
    openSecretModal(`/api/admin/totp-entries/${button.dataset.totpSecrets}/secrets`, renderTotpSecrets)));
  document.querySelectorAll('[data-totp-edit]').forEach((button) => button.addEventListener('click', () => openTotpEditor(button.dataset.totpEdit)));
  document.querySelectorAll('[data-totp-delete]').forEach((button) => button.addEventListener('click', async () => {
    if (!confirm('确认永久删除这一条 2FA 密钥？')) return;
    await api(`/api/admin/totp-entries/${button.dataset.totpDelete}`, { method: 'DELETE' });
    await loadState();
    toastMessage('2FA 记录已删除');
  }));
  document.querySelectorAll('[data-alias-toggle]').forEach((button) => button.addEventListener('click', async () => {
    await api(`/api/admin/aliases/${button.dataset.aliasToggle}/toggle`, { method: 'POST' }); await loadState();
  }));
  document.querySelectorAll('[data-session-revoke]').forEach((button) => button.addEventListener('click', async () => {
    await api(`/api/admin/sessions/${button.dataset.sessionRevoke}`, { method: 'DELETE' });
    await loadState(); toastMessage('该设备已退出');
  }));
}

function openAccountEditor(id) {
  const account = adminPagination.accounts.rows.find((row) => String(row.id) === String(id));
  if (!account) return;
  const provider = inferMailProvider(account);
  openModal('编辑母邮箱', `<form id="account-edit-form"><div class="form-grid"><div class="field"><label for="edit-account-provider">邮箱服务商</label><select id="edit-account-provider" disabled>${mailProviderOptions(provider)}</select></div><div class="field"><label for="edit-account-email">母邮箱地址</label><input id="edit-account-email" readonly type="email" required value="${escapeHtml(account.email)}"></div><div class="field"><label id="edit-account-password-label" for="edit-account-password">授权密码</label><input id="edit-account-password" type="password" autocomplete="new-password" placeholder="留空表示不修改"></div><div class="field"><label for="edit-account-imap">IMAP 服务器</label><input id="edit-account-imap" readonly></div></div><p id="edit-account-help" class="muted compact-note"></p><p class="muted compact-note">保存前会实际测试登录。密码留空时继续使用当前加密凭据；更换邮箱或服务商请添加新母邮箱，原邮件与同步进度将保留。</p><p id="modal-error" class="message"></p><div class="form-actions"><button class="btn btn-secondary" type="button" data-cancel>取消</button><button class="btn btn-primary" type="submit"><i data-lucide="save" class="icon"></i><span>测试并保存</span></button></div></form>`);
  document.querySelector('[data-cancel]').addEventListener('click', closeModal);
  updateMailProviderFields('edit-account', { keepPassword: true });
  if (account.pending_auth || account.oauth) {
    modalRoot.querySelector('#edit-account-password').placeholder = '使用密码时请填写';
    modalRoot.querySelector('#edit-account-help + p').textContent = '保存授权密码将切换为密码登录。已暂停的账户需要手动启用。';
  }
  if (account.oauth) {
    const disconnect = document.createElement('button');
    disconnect.type = 'button';
    disconnect.className = 'btn btn-danger';
    disconnect.textContent = '断开微软授权';
    disconnect.onclick = async () => {
      if (!confirm('确认清除本地 IMAP 授权并停用邮箱？如需撤销应用权限，请同时前往微软账户管理。')) return;
      try {
        await api('/api/admin/microsoft/'+id,{method:'DELETE'});
        closeModal();
        await loadState();
      } catch (error) { toastMessage(error.message); }
    };
    modalRoot.querySelector('#edit-account-help').after(disconnect);
  }
  document.querySelector('#account-edit-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      await api(`/api/admin/mail-account/${id}`, { method: 'PATCH', body: JSON.stringify({
        provider: document.querySelector('#edit-account-provider').value,
        email: document.querySelector('#edit-account-email').value,
        appPassword: document.querySelector('#edit-account-password').value
      }) });
      closeModal(); await loadState(); toastMessage('母邮箱配置已更新');
    } catch (error) {
      document.querySelector('#modal-error').textContent = error.message;
      button.disabled = false;
    }
  });
  lucide.createIcons();
}

async function openSecretModal(url, render) {
  openModal('查看详情', '<p role="status" class="muted">正在加载…</p>');
  const pending = modalRoot.querySelector('[role="status"]');
  try {
    const data = await api(url, { method: 'POST' });
    // A late response must not reopen a closed dialog or replace a newer one.
    if (pending.isConnected) render(data);
  } catch (error) {
    if (!pending.isConnected) return;
    pending.className = 'message';
    pending.textContent = error.message;
  }
}

function renderAccountSecrets(data) {
  const provider = mailProviderDetails[inferMailProvider(data)];
  openModal('邮箱凭据', `<p class="muted">${escapeHtml(provider.label)} · ${escapeHtml(data.email)} · ${escapeHtml(data.host)}:${data.port}。关闭窗口后，页面不会继续保留明文密码。</p>${secretSection(provider.passwordLabel, data.appPassword, 'copy-app-password', '授权密码为空。')}`);
  document.querySelector('#copy-app-password').addEventListener('click', () => navigator.clipboard.writeText(data.appPassword).then(() => toastMessage('邮箱授权密码已复制')));
  lucide.createIcons();
}

function openAliasEditor(id) {
  const alias = adminPagination.aliases.rows.find((row) => String(row.id) === String(id));
  if (!alias) return;
  const options = state.data.accountOptions.map((row) => `<option value="${row.id}" ${String(row.id) === String(alias.mail_account_id) ? 'selected' : ''}>${escapeHtml(row.email)}</option>`).join('');
  openModal('编辑子邮箱', `<form id="alias-edit-form"><div class="form-grid"><div class="field"><label for="edit-alias-account">所属母邮箱</label><select id="edit-alias-account">${options}</select></div><div class="field"><label for="edit-alias-address">子邮箱地址</label><input id="edit-alias-address" type="email" required value="${escapeHtml(alias.address)}"></div><div class="field"><label for="edit-alias-label">备注</label><input id="edit-alias-label" maxlength="80" value="${escapeHtml(alias.label || '')}"></div></div><div data-expiry></div><p class="muted compact-note">改地址或母邮箱将撤销旧密钥并隔离历史邮件。仅改备注或有效期会保留密钥。</p><p id="modal-error" class="message"></p><div class="form-actions"><button class="btn btn-secondary" type="button" data-cancel>取消</button><button class="btn btn-primary" type="submit"><i data-lucide="save" class="icon"></i><span>保存修改</span></button></div></form>`);
  document.querySelector('[data-cancel]').addEventListener('click', closeModal);
  const expiry = mountExpiry(modalRoot.querySelector('[data-expiry]'),alias.token_expires_at);
  document.querySelector('#alias-edit-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const mailAccountId = document.querySelector('#edit-alias-account').value;
      const address = document.querySelector('#edit-alias-address').value.trim().toLowerCase();
      const confirmRebind = mailAccountId !== String(alias.mail_account_id) || address !== alias.address;
      if (confirmRebind && !confirm(`更换绑定会隔离 ${alias.message_count} 封历史邮件并撤销旧查询密钥、取码链接和原查询 API 授权。保存后请重新查看或导出密钥。继续吗？`)) return;
      await api(`/api/admin/aliases/${id}`, { method: 'PATCH', body: JSON.stringify({
        mailAccountId, address, confirmRebind,
        label: document.querySelector('#edit-alias-label').value,
        expiry: expiry.read()
      }) });
      closeModal(); await loadState(); toastMessage('子邮箱已更新');
    } catch (error) { document.querySelector('#modal-error').textContent = error.message; }
  });
  lucide.createIcons();
}

function openTotpEditor(id) {
  const entry = adminPagination.totp.rows.find((row) => String(row.id) === String(id));
  if (!entry) return;
  openModal('编辑 2FA 备注', `<form id="totp-edit-form"><div class="field"><label for="edit-totp-issuer">平台名称</label><input id="edit-totp-issuer" maxlength="120" value="${escapeHtml(entry.issuer || '')}" placeholder="例如 GitHub"></div><div class="field"><label for="edit-totp-account">账号备注</label><input id="edit-totp-account" maxlength="160" value="${escapeHtml(entry.account_name || '')}" placeholder="例如 user@example.com"></div><p class="muted compact-note">这里只修改平台和账号备注，不会修改原始 2FA 密钥。</p><p id="modal-error" class="message"></p><div class="form-actions"><button class="btn btn-secondary" type="button" data-cancel>取消</button><button class="btn btn-primary" type="submit"><i data-lucide="save" class="icon"></i><span>保存修改</span></button></div></form>`);
  document.querySelector('[data-cancel]').addEventListener('click', closeModal);
  document.querySelector('#totp-edit-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      await api(`/api/admin/totp-entries/${id}`, { method: 'PATCH', body: JSON.stringify({
        issuer: document.querySelector('#edit-totp-issuer').value,
        accountName: document.querySelector('#edit-totp-account').value
      }) });
      closeModal(); await loadState(); toastMessage('2FA 备注已更新');
    } catch (error) { document.querySelector('#modal-error').textContent = error.message; }
  });
  lucide.createIcons();
}

function formatAliasSecrets(rows) {
  return rows.map((row) => `${row.address}--${row.token}`).join('\n');
}

function downloadText(filename, value, type='text/plain;charset=utf-8') {
  const blob = new Blob([value], {type});
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function showImportedAliases(data) {
  openModal('批量导入完成', `<p>成功创建 ${data.created.length} 条，跳过 ${data.skipped.length} 条。</p>${data.created.length ? `<div class="secret-box import-results">${data.created.map((row) => `${escapeHtml(row.address)}--${escapeHtml(row.token)}`).join('\n')}</div><div class="form-actions"><button id="download-import-results" class="btn btn-primary"><i data-lucide="download" class="icon"></i><span>下载新密钥</span></button></div>` : ''}${data.skipped.length ? `<p class="muted compact-note">跳过：${data.skipped.map((row) => `${escapeHtml(row.address || '空值')}（${escapeHtml(row.reason)}）`).join('、')}</p>` : ''}`);
  const button = document.querySelector('#download-import-results');
  if (button) button.addEventListener('click', async () => {
    button.disabled = true;
    downloadText(`icloud-hq-aliases-${new Date().toISOString().slice(0, 10)}.txt`, formatAliasSecrets(data.created));
    try {
      await api('/api/admin/aliases/export/confirm', { method: 'POST', body: JSON.stringify({ aliasIds: data.created.map((row) => row.id) }) });
      loadAdminList('aliases').catch(error => toastMessage(error.message));
      toastMessage(`已下载并标记 ${data.created.length} 个子邮箱`);
    } catch (error) {
      toastMessage(`文件已下载，但导出状态确认失败：${error.message}`);
      button.disabled = false;
    }
  });
  lucide.createIcons();
}

function secretSection(title, value, copyId, missingText) {
  return `<section class="secret-section"><h3>${escapeHtml(title)}</h3>${value ? `<div class="secret-row"><div class="secret-box">${escapeHtml(value)}</div><button id="${copyId}" class="btn btn-secondary btn-icon" type="button" title="复制${escapeHtml(title)}" aria-label="复制${escapeHtml(title)}"><i data-lucide="copy" class="icon"></i></button></div>` : `<p class="muted">${escapeHtml(missingText)}</p>`}</section>`;
}

function renderAliasSecrets(data) {
  const tokenMissing = data.queryTokenRecoverable ? '查询密钥为空。' : '这是升级前创建的旧查询密钥，数据库仅保存不可逆摘要。请重置密钥后再查看。';
  openModal('查询密钥', `<p class="muted">${escapeHtml(data.address)}。关闭窗口后，页面不会继续保留这些明文。</p>${secretSection('查询密钥', data.queryToken, 'copy-query-token', tokenMissing)}`);
  const bindCopy = (selector, value, message) => {
    const button = document.querySelector(selector);
    if (button) button.addEventListener('click', async () => { await navigator.clipboard.writeText(value); toastMessage(message); });
  };
  bindCopy('#copy-query-token', data.queryToken, '查询密钥已复制');
  lucide.createIcons();
}

function renderTotpSecrets(data) {
  const title = [data.issuer, data.accountName].filter(Boolean).join(' · ') || '独立 2FA';
  openModal(title, `<p class="muted">关闭窗口后，页面不会继续保留这些明文。</p>${secretSection('2FA 手动密钥', data.secret, 'copy-totp-secret', '密钥为空。')}<section class="secret-section"><h3>当前 2FA 验证码</h3><div class="secret-row"><div class="secret-box code-secret">${escapeHtml(data.code)}</div><button id="copy-totp-code-admin" class="btn btn-secondary btn-icon" type="button" title="复制 2FA 验证码" aria-label="复制 2FA 验证码"><i data-lucide="copy" class="icon"></i></button></div><p class="muted compact-note">剩余约 ${data.remaining} 秒。${data.legacyAliasAddress ? ` 此记录由旧邮箱配置 ${escapeHtml(data.legacyAliasAddress)} 自动迁移。` : ''}</p></section>`);
  document.querySelector('#copy-totp-secret').addEventListener('click', () => navigator.clipboard.writeText(data.secret).then(() => toastMessage('2FA 手动密钥已复制')));
  document.querySelector('#copy-totp-code-admin').addEventListener('click', () => navigator.clipboard.writeText(data.code).then(() => toastMessage('2FA 验证码已复制')));
  lucide.createIcons();
}

function setSidebarOpen(open) {
  document.querySelector('#admin-sidebar')?.classList.toggle('open', open);
  document.querySelector('#sidebar-overlay')?.classList.toggle('hidden', !open);
  document.querySelector('#sidebar-toggle')?.setAttribute('aria-expanded', String(open));
}

function activateAdminSection(name, options = {}) {
  const button = document.querySelector(`.nav button[data-section="${name}"]`);
  const section = document.querySelector(`#${name}`);
  if (!button || !section) return;
  if (state.activeSection === 'aliases' && name !== 'aliases') clearAliasSelection();
  state.activeSection = name;
  document.querySelectorAll('.nav button[data-section]').forEach((item) => item.classList.toggle('active', item === button));
  document.querySelectorAll('.section').forEach((item) => item.classList.toggle('active', item === section));
  document.querySelector('#page-title').textContent = button.title;
  document.querySelector('#admin-search-results')?.classList.add('hidden');
  setSidebarOpen(false);
  if (!options.keepScroll) window.scrollTo({ top: 0, behavior: 'smooth' });
  if (name === 'logs' || name === 'system') loadOperations(name).catch(error => toastMessage(error.message));
  if (name.startsWith('api-')) loadIntegration(name.slice(4),0,options.errors).catch(error => toastMessage(error.message));
  if (name === 'messages' && !options.skipLoad) loadInbox().catch((error) => toastMessage(error.message));
}

function focusOverviewPanel(selector) {
  const panel = document.querySelector(selector);
  if (!panel) return;
  panel.classList.remove('is-highlighted');
  requestAnimationFrame(() => {
    panel.classList.add('is-highlighted');
    panel.focus({ preventScroll: true });
    panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => panel.classList.remove('is-highlighted'), 1600);
  });
}

function runOverviewAction(action) {
  if (action === 'enabled-aliases') {
    clearAliasSelection();
    document.querySelector('#alias-search').value = '';
    document.querySelector('#alias-account-filter').value = '';
    document.querySelector('#alias-status-filter').value = 'enabled';
    adminPagination.aliases.page = 1;
    loadAdminList('aliases').catch((error) => toastMessage(error.message));
    activateAdminSection('aliases');
    return;
  }
  if (action === 'query-audit') {
    focusOverviewPanel('#overview-audit-panel');
    return;
  }
  if (action === 'code-messages') {
    document.querySelector('#message-code-only').checked = true;
    document.querySelector('#message-search').value = '';
    activateAdminSection('messages');
    return;
  }
  if (action === 'messages') {
    document.querySelector('#message-code-only').checked = false;
    document.querySelector('#message-search').value = '';
  }
  if (action === 'mailboxes') {
    document.querySelector('#account-search').value = '';
    document.querySelector('#account-status-filter').value = '';
  }
  if (action === 'totp-entries') {
    document.querySelector('#totp-search').value = '';
    adminPagination.totp.page = 1;
    loadAdminList('totp').catch((error) => toastMessage(error.message));
  }
  activateAdminSection(action);
}

async function renderGlobalSearch(query) {
  const target = document.querySelector('#admin-search-results');
  if (!target) return;
  const value = query.trim();
  if (!value) {
    target.innerHTML = '';
    target.classList.add('hidden');
    return;
  }
  const { results } = await api(`/api/admin/search?keyword=${encodeURIComponent(value)}`);
  if (document.querySelector('#global-search')?.value.trim() !== value) return;
  target.innerHTML = results.length ? results.map((row) => `<button type="button" data-search-section="${row.section}" data-search-value="${escapeHtml(row.value)}"><span class="search-result-icon"><i data-lucide="${row.icon}"></i></span><span class="search-result-copy"><small>${row.type}</small><strong>${escapeHtml(row.title)}</strong><span>${escapeHtml(row.detail)}</span></span><i data-lucide="arrow-up-right" class="search-result-arrow"></i></button>`).join('') : empty('没有找到匹配内容');
  target.classList.remove('hidden');
  target.querySelectorAll('[data-search-section]').forEach((button) => button.addEventListener('click', () => {
    const inputIds = { mailboxes: 'account-search', aliases: 'alias-search', 'totp-entries': 'totp-search', messages: 'message-search' };
    const input = document.querySelector(`#${inputIds[button.dataset.searchSection]}`);
    if (input) input.value = button.dataset.searchValue;
    if (button.dataset.searchSection === 'messages') {
      activateAdminSection('messages');
    } else {
      if (button.dataset.searchSection === 'mailboxes') adminPagination.accounts.page = 1;
      if (button.dataset.searchSection === 'aliases') {
        clearAliasSelection();
        adminPagination.aliases.page = 1;
      }
      if (button.dataset.searchSection === 'totp-entries') adminPagination.totp.page = 1;
      const listKey = { mailboxes: 'accounts', aliases: 'aliases', 'totp-entries': 'totp' }[button.dataset.searchSection];
      if (listKey) loadAdminList(listKey).catch((error) => toastMessage(error.message));
      activateAdminSection(button.dataset.searchSection);
    }
  }));
  lucide.createIcons();
}

document.querySelectorAll('.nav button[data-section]').forEach((button) => button.addEventListener('click', () => activateAdminSection(button.dataset.section)));
document.querySelectorAll('[data-go-section]').forEach((button) => button.addEventListener('click', () => activateAdminSection(button.dataset.goSection)));
document.querySelector('#stats')?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-overview-action]');
  if (button) runOverviewAction(button.dataset.overviewAction);
});
document.querySelector('#sidebar-toggle')?.addEventListener('click', () => setSidebarOpen(!document.querySelector('#admin-sidebar')?.classList.contains('open')));
document.querySelector('#sidebar-overlay')?.addEventListener('click', () => setSidebarOpen(false));

document.querySelector('#refresh').addEventListener('click', loadState);
document.querySelector('#topbar-refresh')?.addEventListener('click', () => {
  const name = state.activeSection;
  (['logs','system'].includes(name) ? loadOperations(name) : loadState()).catch(error => toastMessage(error.message));
});
document.querySelector('#reconcile-button').onclick = openReconciliation;
document.querySelector('#review-mail').onclick = () => inspectHistory().catch(error => toastMessage(error.message));
document.querySelector('#refresh-inbox')?.addEventListener('click', () => loadInbox().catch((error) => toastMessage(error.message)));
document.querySelector('#load-more-messages')?.addEventListener('click', () => loadInboxMessages(true).catch((error) => toastMessage(error.message)));
document.querySelector('#load-more-mailboxes').addEventListener('click', () => loadInboxMailboxes(true).catch(error => toastMessage(error.message)));
document.querySelector('#message-code-only').addEventListener('change', () => loadInboxMessages().catch(error => toastMessage(error.message)));

document.querySelector('.inbox-mailboxes').addEventListener('click', event => {
  const button = event.target.closest('[data-inbox-account]');
  if (!button) return;
  const id = button.dataset.inboxAccount;
  if (id === inbox.accountId && inbox.listKey) return;
  inbox.accountId = id;
  selectInboxRow(event.currentTarget, button);
  loadInboxMessages().catch(error => toastMessage(error.message));
});
document.querySelector('#inbox-message-list').addEventListener('click', event => {
  const button = event.target.closest('[data-inbox-message]');
  if (button) openInboxMessage(button).catch(error => toastMessage(error.message));
});
['account-search', 'account-status-filter', 'alias-search', 'alias-account-filter', 'alias-status-filter', 'totp-search'].forEach((id) => {
  const element = document.querySelector(`#${id}`);
  const eventName = element?.tagName === 'SELECT' ? 'change' : 'input';
  element?.addEventListener(eventName, () => {
    clearTimeout(state.listSearchTimer);
    const listKey = id.startsWith('account-') ? 'accounts' : id === 'totp-search' ? 'totp' : 'aliases';
    if (listKey === 'aliases') clearAliasSelection();
    adminPagination[listKey].page = 1;
    const run = () => loadAdminList(listKey).catch((error) => toastMessage(error.message));
    if (eventName === 'input') state.listSearchTimer = setTimeout(run, 250); else run();
  });
});
document.querySelector('#global-search')?.addEventListener('input', (event) => {
  clearTimeout(state.globalSearchTimer);
  state.globalSearchTimer = setTimeout(() => renderGlobalSearch(event.target.value).catch((error) => toastMessage(error.message)), 250);
});
document.querySelector('#global-search')?.addEventListener('focus', (event) => renderGlobalSearch(event.target.value).catch((error) => toastMessage(error.message)));
document.addEventListener('click', (event) => {
  if (!event.target.closest('.admin-global-search')) document.querySelector('#admin-search-results')?.classList.add('hidden');
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (modalRoot.children.length) closeModal();
    else {
      setSidebarOpen(false);
      document.querySelector('#admin-search-results')?.classList.add('hidden');
    }
  }
});
document.querySelector('#message-search')?.addEventListener('input', () => {
  clearTimeout(inbox.searchTimer);
  inbox.searchTimer = setTimeout(() => loadInbox().catch(error => toastMessage(error.message)), 250);
});

function exportAliases(mode,selection=aliasRows('selected'),preset) {
  exportMenu.open=false;
  if (mode==='selected' && !selection.length) return toastMessage('请先勾选子邮箱');
  const choices=Object.keys(aliasFormats).filter(f=>f!=='url');
  const scope={new:'未导出密钥的邮箱',all:'全部邮箱',undistributed:'未分发邮箱',selected:'选中的 '+selection.length+' 个邮箱'}[mode];
  openModal('导出'+scope,`<form id="delivery-export" class="form-grid">
    <label class="field">导出内容<select name="format">${choices.map(f=>'<option value="'+f+'">'+aliasFormats[f]+'</option>').join('')}</select></label>
    <label class="field">文件类型<select name="file"><option value="txt">TXT 文本</option><option value="csv">CSV 表格</option></select></label>
    <p class="muted" data-preview></p><p class="muted" data-notice></p>
    <div class="form-actions"><button class="btn btn-primary" type="submit">下载文件</button></div>
  </form>`);
  const form=modalRoot.querySelector('#delivery-export');
  const {format,file}=form.elements;
  format.value=preset || formatPreference('exportFormat','pair',choices);
  file.value=formatPreference('exportType','txt',['txt','csv']);
  form.onchange=()=>{
    form.querySelector('[data-preview]').textContent='每行字段为 '+aliasColumns(format.value).join(file.value==='csv'?', ':'--');
    form.querySelector('[data-notice]').textContent=(includesLink(format.value)?'没有链接时会创建。持有人能持续取码，请妥善保管。':'')+
      (includesKey(format.value)?'下载后标记密钥已导出。':'不改变密钥导出记录。')+'不会标记已分发。';
  };
  form.onchange();
  form.onsubmit=async event=>{
    event.preventDefault();
    const dialog=form.closest('.modal');
    if (dialog.getAttribute('aria-busy')==='true') return;
    dialog.setAttribute('aria-busy','true');
    const f=format.value, type=file.value;
    for (const control of form.elements) control.disabled=true;
    let downloaded=false;
    try {
      let rows=selection, data;
      if (mode!=='selected' && (includesLink(f) || !includesKey(f))) {
        rows=await collectAliases({new:'new',all:'',undistributed:'undistributed'}[mode]);
        if (!rows.length) return toastMessage('当前范围没有可导出邮箱');
      }
      if (includesKey(f)) {
        data=(mode==='selected'||includesLink(f))
          ? await api('/api/admin/aliases/export/selected',{method:'POST',body:JSON.stringify({items:aliasItems(rows)})})
          : await api(`/api/admin/aliases/export?mode=${mode}`);
        if (!data.aliases.length) return toastMessage(data.skipped?'没有可导出的密钥，请先重置旧密钥':'没有可导出的邮箱');
        if (includesLink(f) && (data.disabled || data.expired || data.skipped)) throw new Error('请取消勾选停用、过期或密钥不可恢复的邮箱后再导出');
        if ((data.disabled || data.expired || data.skipped) &&
          !confirm(`有 ${data.disabled} 个停用项、${data.expired} 个过期项，跳过 ${data.skipped} 个不可恢复的密钥。继续下载吗？`)) return;
      }
      const output=includesLink(f) ? await combineLinks(rows,data?.aliases,'export') : data?.aliases || rows;
      const csv=type==='csv';
      downloadText(`codemail-${mode}-${f}-${new Date().toISOString().slice(0,10)}.${type}`,
        formattedAliasRows(output,f,location.origin,csv),csv?'text/csv;charset=utf-8':'text/plain;charset=utf-8');
      downloaded=true;
      savePreference('exportFormat',f);
      savePreference('exportType',type);
      if (data?.exportToken) {
        await api('/api/admin/aliases/export/confirm',{method:'POST',body:JSON.stringify({exportToken:data.exportToken})});
        loadAdminList('aliases').catch(error=>toastMessage(error.message));
      }
      toastMessage('已导出 '+output.length+' 项 · '+aliasFormats[f]);
    } catch(error) { toastMessage(downloaded?'已下载，导出状态确认失败，请刷新核对':error.message); }
    finally {
      dialog.removeAttribute('aria-busy');
      if (downloaded) closeModal();
      else for (const control of form.elements) control.disabled=false;
    }
  };
}

document.querySelector('#export-new-aliases').onclick=()=>exportAliases('new');
document.querySelector('#export-selected-aliases').onclick=()=>exportAliases('selected');
document.querySelector('#export-undistributed-aliases').onclick=()=>exportAliases('undistributed');
document.querySelector('#export-all-aliases').onclick=()=>exportAliases('all');

document.querySelector('#import-aliases').addEventListener('click', () => {
  if (!state.data.accountOptions.length) return toastMessage('请先接入母邮箱');
  const options = state.data.accountOptions.map((row) => `<option value="${row.id}">${escapeHtml(row.email)}</option>`).join('');
  openModal('批量导入子邮箱', `<form id="alias-import-form"><div class="field"><label for="import-alias-account">所属母邮箱</label><select id="import-alias-account">${options}</select></div><div class="field"><label for="import-alias-lines">子邮箱列表</label><textarea id="import-alias-lines" rows="10" required placeholder="alias1@icloud.com,账号 01&#10;alias2@icloud.com,账号 02"></textarea><div class="field-tools"><small><span id="alias-import-count">0</span> / 100 个子邮箱</small></div></div><p class="muted compact-note">每行一个子邮箱，可在英文逗号后填写备注，最多导入 100 条。已存在的地址会自动跳过。</p><p id="modal-error" class="message"></p><div class="form-actions"><button class="btn btn-secondary" type="button" data-cancel>取消</button><button class="btn btn-primary" type="submit"><i data-lucide="upload" class="icon"></i><span>开始导入</span></button></div></form>`);
  document.querySelector('[data-cancel]').addEventListener('click', closeModal);
  document.querySelector('#import-alias-lines').addEventListener('input', (event) => {
    const count = event.target.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).length;
    document.querySelector('#alias-import-count').textContent = String(count);
    document.querySelector('#alias-import-count').parentElement.classList.toggle('danger-text', count > 100);
  });
  document.querySelector('#alias-import-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const aliases = document.querySelector('#import-alias-lines').value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
      const [address, ...labelParts] = line.split(',');
      return { address: address.trim(), label: labelParts.join(',').trim() };
    });
    if (aliases.length > 100) return void (document.querySelector('#modal-error').textContent = '每次最多批量导入 100 个子邮箱');
    try {
      const data = await api('/api/admin/aliases/import', { method: 'POST', body: JSON.stringify({
        mailAccountId: document.querySelector('#import-alias-account').value,
        aliases
      }) });
      await loadState(); showImportedAliases(data);
    } catch (error) { document.querySelector('#modal-error').textContent = error.message; }
  });
  lucide.createIcons();
});

document.querySelector('#revoke-other-sessions').addEventListener('click', async () => {
  if (!confirm('确认退出除当前浏览器外的所有管理端会话？')) return;
  const data = await api('/api/admin/sessions/revoke-others', { method: 'POST' });
  await loadState(); toastMessage(`已退出 ${data.revoked} 个其他会话`);
});

document.querySelector('#import-accounts').addEventListener('click', () => {
  clearTimeout(state.importPollTimer);
  openModal('批量接入母邮箱', `<form id="account-import-form"><div class="field"><label for="account-import-lines">CSV 账户列表</label><textarea id="account-import-lines" rows="12" required spellcheck="false" placeholder="email,provider,password&#10;account1@icloud.com,icloud,xxxx-xxxx-xxxx-xxxx&#10;account2@gmail.com,gmail,abcdefghijklmnop"></textarea><div class="field-tools"><small><span id="account-import-count">0</span> / 10 个母邮箱</small><small>支持 iCloud、Gmail、Outlook，可留空 provider 自动识别</small></div></div><p class="muted compact-note">前端只做格式预检，实际登录验证和最近 7 天首次同步由后台异步执行。凭据加密保存，接口不会再次明文返回。</p><p id="modal-error" class="message"></p><div id="account-import-progress"></div><div id="account-import-actions" class="form-actions"><button class="btn btn-secondary" type="button" data-cancel>取消</button><button class="btn btn-primary" type="submit"><i data-lucide="upload" class="icon"></i><span>确认导入</span></button></div></form>`);
  const textarea = document.querySelector('#account-import-lines');
  const count = document.querySelector('#account-import-count');
  document.querySelector('[data-cancel]').addEventListener('click', () => {
    clearTimeout(state.importPollTimer);
    closeModal();
  });
  textarea.addEventListener('input', () => {
    const total = parseAccountImportText(textarea.value).length;
    count.textContent = String(total);
    count.parentElement.classList.toggle('danger-text', total > 10);
  });
  document.querySelector('#account-import-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const accounts = parseAccountImportText(textarea.value);
    const errorBox = document.querySelector('#modal-error');
    errorBox.textContent = '';
    if (!accounts.length) return void (errorBox.textContent = '请至少填写一个邮箱账户');
    if (accounts.length > 10) return void (errorBox.textContent = '每次最多批量导入 10 个母邮箱');
    const invalid = accounts.find((item) => !item.email.includes('@') || item.password.length < 8);
    if (invalid) return void (errorBox.textContent = `请检查 ${invalid.email || '空邮箱'} 的邮箱格式和授权密码`);
    const button = event.currentTarget.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const result = await api('/api/admin/mail-accounts/import', { method: 'POST', body: JSON.stringify({ accounts }) });
      document.querySelector('#account-import-actions').remove();
      textarea.disabled = true;
      await pollImportJob(result.jobId);
    } catch (error) {
      errorBox.textContent = error.message;
      button.disabled = false;
    }
  });
  lucide.createIcons();
});

document.querySelector('#add-account').addEventListener('click', () => {
  openModal('接入母邮箱', `<form id="account-form"><div class="form-grid"><div class="field"><label for="account-provider">邮箱服务商</label><select id="account-provider">${mailProviderOptions()}</select></div><div class="field"><label for="account-email">母邮箱地址</label><input id="account-email" type="email" required placeholder="name@example.com"></div><div class="field"><label id="account-password-label" for="account-password">授权密码</label><input id="account-password" type="password" minlength="8" required autocomplete="new-password"></div><div class="field"><label for="account-imap">IMAP 服务器</label><input id="account-imap" readonly></div></div><p id="account-help" class="muted compact-note"></p><p id="modal-error" class="message"></p><div class="form-actions"><button class="btn btn-secondary" type="button" data-cancel>取消</button><button class="btn btn-primary" type="submit"><i data-lucide="plug-zap" class="icon"></i><span>测试并保存</span></button></div></form>`);
  document.querySelector('[data-cancel]').addEventListener('click', closeModal);
  document.querySelector('#account-provider').addEventListener('change', () => updateMailProviderFields('account'));
  updateMailProviderFields('account');
  document.querySelector('#account-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const button = event.currentTarget.querySelector('[type="submit"]'); button.disabled = true;
    try { await api('/api/admin/mail-account', { method: 'POST', body: JSON.stringify({ provider: document.querySelector('#account-provider').value, email: document.querySelector('#account-email').value, appPassword: document.querySelector('#account-password').value }) }); closeModal(); await loadState(); toastMessage('母邮箱已接入'); }
    catch (error) { document.querySelector('#modal-error').textContent = error.message; button.disabled = false; }
  });
  lucide.createIcons();
});

document.querySelector('#bulk-alias-picker').addEventListener('click', () => openAliasBatch().catch(error => toastMessage(error.message)));
document.querySelector('#add-alias').addEventListener('click', () => {
  if (!state.data.accountOptions.length) return toastMessage('请先接入母邮箱');
  const options = state.data.accountOptions.map((row) => `<option value="${row.id}">${escapeHtml(row.email)}</option>`).join('');
  openModal('添加子邮箱', `<form id="alias-form"><div class="form-grid"><div class="field"><label for="alias-account">所属母邮箱</label><select id="alias-account">${options}</select></div><div class="field"><label for="alias-address">子邮箱地址</label><input id="alias-address" type="email" required></div><div class="field"><label for="alias-label">备注</label><input id="alias-label" maxlength="80" placeholder="例如：测试账号 01"></div></div><div data-expiry></div><p id="modal-error" class="message"></p><div class="form-actions"><button class="btn btn-secondary" type="button" data-cancel>取消</button><button class="btn btn-primary" type="submit"><i data-lucide="key-round" class="icon"></i><span>创建并生成密钥</span></button></div></form>`);
  document.querySelector('[data-cancel]').addEventListener('click', closeModal);
  const expiry = mountExpiry(modalRoot.querySelector('[data-expiry]'));
  document.querySelector('#alias-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const button = event.currentTarget.querySelector('[type="submit"]'); button.disabled = true;
    try { const data = await api('/api/admin/aliases', { method: 'POST', body: JSON.stringify({ mailAccountId: document.querySelector('#alias-account').value, address: document.querySelector('#alias-address').value, label: document.querySelector('#alias-label').value, expiry: expiry.read() }) }); closeModal(); await loadState(); showSecret(data.token); }
    catch (error) { document.querySelector('#modal-error').textContent = error.message; button.disabled = false; }
  });
  lucide.createIcons();
});

document.querySelector('#setup-totp').addEventListener('click', async () => {
  const setup = await api('/api/admin/totp/setup', { method: 'POST' });
  openModal('启用 TOTP', `<img class="qr" src="${setup.qrDataUrl}" alt="TOTP 二维码"><p>用身份验证器扫描二维码，然后输入当前六位动态码。</p><div class="secret-box">${escapeHtml(setup.secret)}</div><form id="totp-form"><div class="field"><label for="totp-code">六位动态码</label><input id="totp-code" inputmode="numeric" maxlength="6" required></div><p id="modal-error" class="message"></p><div class="form-actions"><button class="btn btn-primary" type="submit">确认启用</button></div></form>`);
  document.querySelector('#totp-form').addEventListener('submit', async (event) => {
    event.preventDefault(); try { await api('/api/admin/totp/enable', { method: 'POST', body: JSON.stringify({ secret: setup.secret, code: document.querySelector('#totp-code').value }) }); closeModal(); await loadState(); toastMessage('TOTP 已启用'); } catch (error) { document.querySelector('#modal-error').textContent = error.message; }
  });
});

document.querySelector('#password-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try { await api('/api/admin/password', { method: 'POST', body: JSON.stringify({ currentPassword: document.querySelector('#current-password').value, newPassword: document.querySelector('#new-password').value }) }); event.currentTarget.reset(); toastMessage('登录密码已更新'); } catch (error) { toastMessage(error.message); }
});

document.querySelector('#logout').addEventListener('click', async () => { const {loginPath} = await api('/api/admin/logout', { method: 'POST' }); location.replace(loginPath); });

lucide.createIcons();
inbox.emptyDetail = document.querySelector('#inbox-message-detail .inbox-detail-empty').cloneNode(true);
loadState().catch((error) => toastMessage(error.message));
setInterval(() => {
  if (document.hidden || modalRoot.children.length || document.querySelector('.bulk-controls:not([hidden])')) return;
  if (state.activeSection === 'messages') {
    if (inbox.searchTimer || inbox.requests.messages || inbox.requests.accounts) return;
    if (inbox.accountPage === 1) loadInboxMailboxes().catch(() => {});
    if (!inbox.paged) loadInboxMessages().catch(() => {});
  } else if (!state.activeSection.startsWith('api-') && !['logs','system'].includes(state.activeSection)) {
    loadState().catch(() => {});
  }
}, 15000);
