'use strict';

const integrationLabels = {
  query: ['查询 API','按子邮箱授权，只允许读取指定范围内的邮件。','创建查询密钥','查询密钥','仅授权选中的子邮箱。查询密钥不能创建、修改或删除邮箱。'],
  manage: ['管理 API','为外部系统单独分配邮箱管理权限，不允许读取邮件正文。','创建管理密钥','管理密钥','管理密钥按母邮箱授权，操作范围包含其下所有子邮箱。不会返回授权密码或查询密钥。'],
  provider: ['第三方 API 接入','连接已配置的上游服务，独立同步收件记录。','接入服务商','接入来源','系统仅访问部署配置中的 HTTPS 地址。断开来源不会删除历史邮件或改变 IMAP 设置。']
};
const permissionNames = { list:'读取列表', body:'读取正文', create:'创建子邮箱', label:'修改备注', toggle:'启停子邮箱', delete:'删除子邮箱', import:'批量导入子邮箱', accountStatus:'启停母邮箱', accountCreate:'新增母邮箱', accountImport:'导入母邮箱', accountEdit:'母邮箱备注', accountDelete:'删除空母邮箱' };
const apiHelp = {
  query:`GET /api/v1/query/aliases/{子邮箱编号}/messages?keyword=关键词&offset=0
GET /api/v1/query/aliases/{子邮箱编号}/messages/{邮件编号}

列表按发件人和主题搜索。读取正文需要单独授权。停用、过期或改绑后原授权不能再读取。`,
  manage:`GET 或 POST /api/v1/manage/accounts
POST /api/v1/manage/accounts/import，提交 items 数组
PATCH /api/v1/manage/accounts/{母邮箱编号}，仅允许修改 label
DELETE /api/v1/manage/accounts/{母邮箱编号}，需提供 confirmEmail，仅可删除已停用的空账户
新增只接受预授权地址 email、provider、可选 label。由管理员在网页完成授权。
PATCH /api/v1/manage/accounts/{母邮箱编号}/status
子邮箱路径为 /api/v1/manage/accounts/{母邮箱编号}/aliases

GET 或 POST 子邮箱路径，列出或创建子邮箱
POST 子邮箱路径/import，提交 items 数组
PATCH 子邮箱路径/{编号}，更新 label
PATCH 子邮箱路径/{编号}/status，提交 enabled 布尔值
DELETE 子邮箱路径/{编号}，删除子邮箱

创建使用 address 和可选的 label 字段，重复地址自动跳过。`,
  provider:`在 Web 和 Worker 的环境变量 MAIL_SOURCE_URL 中配置同一个 HTTPS 地址。每个接入来源使用独立的 Bearer 凭据，凭据必须仅能访问该母邮箱。

GET ?after=已同步编号&limit=10
返回 {"items":[{"uid":1,"receivedAt":"ISO 时间","raw":"Base64 格式的原始邮件"}]}
编号须递增，空页返回 {"items":[]}。测试连接只读一条，不写入邮件。同步失败会在 5 分钟后重试。`
};

async function startMicrosoft(email,kind) {
  try {
    const {url} = await api('/api/admin/microsoft/start',{method:'POST',body:JSON.stringify({email,kind})});
    location.assign(url);
  } catch (error) { toastMessage(error.message); }
}

function editIntegration(kind, data) {
  const source = kind === 'provider';
  const choices = data.choices.map(item => `<option value="${item.id}">${escapeHtml(item.name)} · #${item.id}</option>`).join('');
  const fields = source
    ? `<label class="field">上游凭据<input type="password" name="secret" required autocomplete="new-password"></label>
       <label class="field">同步间隔（分钟）<input type="number" name="minutes" value="15" required min="1" max="1440"></label>`
    : `<label class="field">有效天数<input type="number" name="days" value="30" required min="1" max="365"></label>
       <div class="grant-options">${data.permissions.map(p => `<label><input type="checkbox" value="${p}" name="permissions" ${p === 'list' ? 'checked' : ''}>${permissionNames[p]}</label>`).join('')}</div>`;
  openModal(integrationLabels[kind][2], `<form class="integration-form">
    <label class="field">名称<input name="name" required maxlength="80"></label>
    <label class="field">${kind === 'query' ? '子邮箱' : '母邮箱'}${source ? '' : '（可多选）'}
      <select name="scope" ${kind === 'manage' ? '' : 'required'} ${source ? '' : 'multiple size="6"'}>${choices}</select></label>
    ${fields}${kind === 'manage' ? '<label class="field">允许新增的母邮箱地址（仅新增或导入权限必填）<textarea name="allowedEmails" placeholder="每行一个完整地址，最多 50 个"></textarea></label>' : ''}<p class="muted">${integrationLabels[kind][4]}</p><p class="danger-text" role="alert"></p>
    <button class="btn btn-primary">${source ? '测试并接入' : '生成密钥'}</button></form>`);
  modalRoot.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const body = { ...Object.fromEntries(fields), scope: fields.getAll('scope'), permissions: fields.getAll('permissions') };
    form.querySelector('button').disabled = true;
    try {
      const result = await api('/api/admin/integrations/' + kind, { method:'POST', body:JSON.stringify(body) });
      if (form.isConnected) {
        closeModal();
        if (result.token) {
          openModal('请保存 API 密钥', `<p>完整密钥只显示一次，关闭后无法再次查看。</p><div class="secret-box">${escapeHtml(result.token)}</div><button class="btn btn-primary">复制密钥</button>`);
          modalRoot.querySelector('.btn-primary').onclick = async () => {
            await navigator.clipboard.writeText(result.token);
            toastMessage('已复制');
          };
        }
      }
      await loadIntegration(kind);
    } catch (error) {
      form.querySelector('[role=alert]').textContent = error.message;
      form.querySelector('button').disabled = false;
    }
  };
}

async function loadIntegration(kind, selected = 0, errors = false) {
  const section = document.querySelector('#api-' + kind);
  const url = '/api/admin/integrations/' + kind;
  const data = await api(url);
  const [title, description, create, label, note] = integrationLabels[kind];
  const source = kind === 'provider';
  const choices = new Map(data.choices.map(item => [String(item.id),item.name]));
  const valid = key => source ? !key.last_error : new Date(key.expires_at) > new Date();
  const counts = [[source ? '接入来源' : '密钥总数',data.keys.length,'key-round'],[source ? '无异常' : '未过期',data.keys.filter(valid).length,'circle-check'],[source ? '今日同步' : '今日调用',data.metrics.calls,'activity'],['今日失败',data.metrics.failed,'triangle-alert']];
  const tabs = [label,source ? '同步日志' : '调用日志','接口说明'];
  const visible = source && errors ? data.keys.filter(key=>key.last_error) : data.keys;
  const rows = visible.map(key => `<tr>
    <td><strong>${escapeHtml(key.name)}</strong><small>#${key.id} ${source ? '进度 ' + key.last_uid : '•••• ' + escapeHtml(key.hint)}</small></td>
    <td>${source ? escapeHtml(choices.get(String(key.account_id))) : key.scope.length + (kind === 'query' ? ' 个子邮箱' : ' 个母邮箱')}</td>
    <td>${source ? key.minutes + ' 分钟' : key.permissions.map(p => permissionNames[p]).join('、')}</td>
    <td>${formatDate(key.last_used_at)}</td>
    <td><span class="badge">${!valid(key) ? (source ? '同步失败' : '已过期') : data.enabled ? '已启用' : '模块关闭'}</span></td>
    <td><button class="btn btn-secondary" data-info="${key.id}">查看详情</button></td></tr>`);
  const logs = data.logs.map(row => `<tr><td>${formatDate(row.created_at)}</td><td>#${escapeHtml(row.target)}</td><td>${escapeHtml(permissionNames[row.action] || row.action)}</td><td>${escapeHtml(row.detail === 'ok' ? '成功' : row.detail)}</td></tr>`);
  const help = apiHelp[kind] + (source ? '' : '\n\n使用 Authorization: Bearer <密钥>，请求体为 JSON。列表每页 50 条，用 offset 翻页。每个密钥每分钟限 60 次。\n400 参数错误，401 凭据无效或模块关闭，403 权限不足，404 未找到，429 请求过多。');
  const content = [table(['名称','授权范围',source ? '同步间隔' : '权限',source ? '最近同步' : '最近调用','状态','操作'],rows),table(['时间','对象','操作','结果'],logs),`<pre class="api-help">${escapeHtml(help)}</pre>`];
  section.innerHTML = `<div class="section-head"><div><h2>${title}</h2><p>${description}</p></div><div class="head-actions">
    ${source && errors ? '<button class="btn btn-secondary" data-all>显示全部来源</button>' : ''}<button class="btn btn-secondary" data-switch>${data.enabled ? '关闭模块' : '启用模块'}</button>${source ? '<button class="btn btn-secondary" data-graph>Microsoft Graph</button>' : ''}<button class="btn btn-primary" data-new ${source && !data.configured ? 'disabled' : ''}>＋ ${create}</button></div></div>
    <div class="compact-stats">${counts.map(([name,value,icon]) => `<div class="api-count"><i class="icon" data-lucide="${icon}"></i>${name}<strong>${value}</strong></div>`).join('')}</div>
    <div class="card"><div class="api-tabs">${tabs.map((name,i) => `<button data-api-tab="${i}" aria-pressed="${i===selected}">${name}</button>`).join('')}</div><div class="table-wrap"></div></div>
    <div class="api-note"><i data-lucide="shield-check" class="icon"></i>${source && !data.configured ? '通用来源需要配置 MAIL_SOURCE_URL。微软邮箱可独立使用 Microsoft Graph 授权。' : note}</div>`;
  const show = i => {
    section.querySelector('.table-wrap').innerHTML = content[i];
    section.querySelectorAll('[data-api-tab]').forEach((button,index) => button.setAttribute('aria-pressed',index===i));
    labelTable(section);
  };
  show(selected);
  section.onclick = async event => {
    const button = event.target.closest('button');
    if (!button) return;
    try {
      if (button.hasAttribute('data-all')) return await loadIntegration(kind);
      if (button.hasAttribute('data-graph')) {
        if (!data.choices.length) return toastMessage('请先接入母邮箱');
        openModal('连接 Microsoft Graph', `<form class="integration-form">
          <label class="field">母邮箱<select required name="email">${data.choices.map(item=>'<option>'+escapeHtml(item.name)+'</option>').join('')}</select></label>
          <p>请使用对应邮箱授权。每 5 分钟同步收件箱，需启用第三方模块。</p>
          <button class="btn btn-primary">前往 Microsoft 授权</button></form>`);
        modalRoot.querySelector('form').onsubmit = event => {
          event.preventDefault();
          startMicrosoft(event.currentTarget.elements.email.value,'graph');
        };
        return;
      }
      const { apiTab, info } = button.dataset;
      if (apiTab !== undefined) return show(Number(apiTab));
      if (button.hasAttribute('data-new')) return editIntegration(kind, data);
      if (button.hasAttribute('data-switch')) {
        button.disabled = true;
        await api(url, {method:'PATCH',body:JSON.stringify({enabled:!data.enabled})});
        await loadIntegration(kind);
      }
      if (!info) return;
      const key = data.keys.find(k => String(k.id) === info);
      const ids = source ? [key.account_id] : key.scope;
      const detail = source ? `下次同步 ${formatDate(key.next_sync)} ${escapeHtml(key.last_error)}` : `到期时间 ${formatDate(key.expires_at)}`;
      openModal(key.name, `<p>${detail}</p>${key.allowed_emails?.length ? `<p>允许新增 ${escapeHtml(key.allowed_emails.join("、"))}</p>` : ''}<div class="api-help">${ids.map(id => `#${id} ${escapeHtml(choices.get(String(id)) || '已删除')}`).join('<br>')}</div><button class="btn btn-danger">${source ? '断开来源' : '撤销密钥'}</button>`);
      modalRoot.querySelector('.btn-danger').onclick = async () => {
        if (!confirm('确认撤销 ' + key.name + ' 的授权？')) return;
        try {
          await api(url + '/' + info, {method:'DELETE'});
          closeModal();
          await loadIntegration(kind);
        } catch (error) { toastMessage(error.message); }
      };
    } catch (error) { button.disabled = false; toastMessage(error.message); }
  };
  lucide.createIcons();
}
