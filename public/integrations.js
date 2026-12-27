'use strict';

const integrationLabels = {
  query: ['查询 API','按邮箱范围分别授权地址、验证码、邮件列表、正文、查询密钥和取码链接。','创建查询密钥','查询密钥','仅取码时勾选「读取验证码」即可。子邮箱查询密钥可用于前台查看邮件，请仅授权给可信平台。'],
  manage: ['管理 API','为外部系统单独分配邮箱管理权限，不允许读取邮件正文。','创建管理密钥','管理密钥','管理密钥按母邮箱授权，操作范围包含其下所有子邮箱。不会返回授权密码或查询密钥。'],
  provider: ['第三方 API 接入','通过自定义 API、固定接口或 Microsoft Graph 同步收件记录。','自定义 API','接入来源','断开来源会停止后续同步，已收邮件仍按原保留期处理。']
};
const permissionNames = { address:'读取邮箱地址', code:'读取验证码', batch_code:'批量查询验证码', batch_list:'批量查询邮件', list:'读取列表', body:'读取正文',
  codeLink:'获取子邮箱取码链接', autoCodeLink:'自动生成取码链接',
  aliasKey:'获取子邮箱查询密钥', batch_aliasKey:'批量获取子邮箱查询密钥',
  create:'创建子邮箱', label:'修改备注', toggle:'启停子邮箱', delete:'删除子邮箱', import:'批量导入子邮箱', accountStatus:'启停母邮箱', accountCreate:'新增母邮箱', accountImport:'导入母邮箱', accountEdit:'母邮箱备注', accountDelete:'删除空母邮箱' };
const apiHelp = {
  query:`子邮箱可填编号或完整地址。放在 URL 中的地址需编码，例如 alias%40example.com。
后台可按子邮箱备注、指定子邮箱、母邮箱或分发状态排除，支持批量粘贴匹配。任意规则命中即排除，列表自动跳过，直接查询或批量包含排除项时返回 403。
指定子邮箱只授权选中的绑定，改绑后需要重新授权。指定母邮箱和全部邮箱会自动包含范围内新增或转入的子邮箱。

读取邮箱地址
GET /api/v1/query/aliases?limit=50&offset=0
返回有效子邮箱的 id 和 address，按授权附带 queryKey 和 codeLink。将 nextOffset 作为下一页 offset，为 null 时结束。
读取邮箱地址和读取验证码独立授权，获取两者时可在同一把查询密钥上同时勾选。

获取子邮箱取码链接（codeLink，默认关闭）
与读取邮箱地址、验证码、列表、正文或查询密钥权限组合使用，原接口按邮箱返回 codeLink，无需额外请求。未授权时省略，暂无可用链接时为 null。
另行勾选自动生成取码链接（autoCodeLink）后，首次查询可签发新链接。撤销、重置或改绑后仅管理员可重新签发。链接独立于 API 密钥，停用 API 不会撤销已发出的链接。

获取子邮箱查询密钥（独立权限 aliasKey，默认关闭）
与原接口权限同时开启时自动附带 queryKey，无需额外请求或传参。
邮箱地址列表和批量查询放在各自的 items 项中。单条验证码、邮件列表、全文检索和正文放在响应顶层。
等待验证码或邮件列表为空时也会附带。密钥无法恢复或邮箱失效时为 null，未授予 aliasKey 时不返回该字段。
仅授予 aliasKey 时可按已知地址或编号使用以下独立接口。
GET /api/v1/query/aliases/{子邮箱}/key
POST /api/v1/query/batch/keys
{"aliases":["alias@example.com","orders@example.com"]}
单条返回 {"alias":"alias@example.com","status":"ready","queryKey":"cv_…"}。批量按输入顺序返回 items，每次 1 至 50 项。
alias 为规范化的输入地址或编号。仅在 ready 时合并 queryKey 到平台的对应记录，不要拼入链接。
越权整批返回 403。停用、过期或改绑失效为 invalid（单查 404），密钥无法恢复为 unavailable（单查 409）。
取密钥不会标记导出或分发。撤销 API 授权后，已获取的子邮箱密钥仍可在前台使用。如需作废，请重置子邮箱密钥。

读取验证码
GET /api/v1/query/aliases/{子邮箱}/code
返回最新有效验证码和时间，暂未收到时返回 {"status":"waiting","code":null}。

读取列表
GET /api/v1/query/aliases/{子邮箱}/messages
返回 items 和 nextCursor，默认 50 条。带上 cursor 翻页，或用 offset。
增加正文权限可读摘要，并用 fullText=true、keyword 和 searchDays（1 至 30 天）全文检索。
增加验证码权限可用 status=code 分页读取含有效验证码的邮件，不能与全文检索同时使用。

读取正文
GET /api/v1/query/aliases/{子邮箱}/messages/{邮件编号}
返回 body 和截断标志 truncated。

批量查询使用相同权限，每次 1 至 50 个子邮箱，按输入顺序返回。任一越权则整批拒绝。
POST /api/v1/query/batch/codes
POST /api/v1/query/batch/messages
{"aliases":[1,"alias@example.com"],"sender":"example.com","keyword":"通知"}
验证码和邮件列表均可用 sender 和 keyword 筛选。批量邮件默认每个邮箱 20 条，可用 limit 调整。

调用示例（请先设置环境变量 QUERY_API_KEY）
curl -H "Authorization: Bearer $QUERY_API_KEY" "${location.origin}/api/v1/query/aliases"
curl -H "Authorization: Bearer $QUERY_API_KEY" "${location.origin}/api/v1/query/aliases/alias%40example.com/code"
curl -H "Authorization: Bearer $QUERY_API_KEY" -H "Content-Type: application/json" -d '{"aliases":[1,2],"limit":5}' "${location.origin}/api/v1/query/batch/messages"`,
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
  provider:`自定义 API
选择已有母邮箱或新建 API 专用母邮箱，填写 HTTPS 地址、认证方式和 JSON 参数。
GET 会把参数附在 URL 后面，POST 发送 JSON 请求体。参数值支持 {email}、{limit} 和 {after}。
使用 {after} 时请让上游按编号递增返回后续邮件。不使用时轮询最近一批，按稳定编号去重。
映射示例：列表 data.items，编号 id，收件人 to.0.address，时间 receivedAt，主题 subject，正文 text。
列表根节点是数组时留空。验证码映射留空时自动提取。请为需要公开查询的地址单独添加子邮箱。
先测试连接，再保存并启用模块。确认母邮箱已启用。错误详情可在同步日志中查看。

固定接口
在 Web 和 Worker 的环境变量 MAIL_SOURCE_URL 中配置同一个 HTTPS 地址。每个接入来源使用独立的 Bearer 凭据，凭据必须仅能访问该母邮箱。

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

const scopeHints = {
  aliases: '选中的子邮箱扣除排除项后生效，改绑后需重新授权。',
  accounts: '所选母邮箱的现有和新增子邮箱按排除规则过滤，转出后自动移除。',
  all: '所有现有和今后新增的子邮箱都在范围内，排除规则优先。'
};

function editSource(data) {
  if (!data.choices.length) return toastMessage('请先接入母邮箱');
  openModal('接入服务商', `<form class="integration-form">
    <label class="field">名称<input name="name" required maxlength="80"></label>
    <label class="field">母邮箱<select required name="scope">${data.choices.map(item=>`<option value="${item.id}">${escapeHtml(item.name)}</option>`).join('')}</select></label>
    <label class="field">上游凭据<input type="password" name="secret" required autocomplete="new-password"></label>
    <label class="field">同步间隔（分钟）<input type="number" name="minutes" value="15" required min="1" max="1440"></label>
    <p class="muted">${integrationLabels.provider[4]}</p><p class="danger-text" role="alert"></p>
    <button class="btn btn-primary">测试并接入</button></form>`);
  const form=modalRoot.querySelector('form');
  form.onsubmit=async event=>{
    event.preventDefault();
    const payload=Object.fromEntries(new FormData(form));
    payload.scope=[payload.scope];
    const submit=form.querySelector('button');
    submit.disabled=true;
    try {
      await api('/api/admin/integrations/provider',{method:'POST',body:JSON.stringify(payload)});
      if(form.isConnected) closeModal();
      await loadIntegration('provider');
    } catch(error) {
      form.querySelector('[role=alert]').textContent=error.message;
      submit.disabled=false;
    }
  };
}

function showKeyList(section,kind,data) {
  const wrap=section.querySelector('.table-wrap');
  const statuses=['已启用','即将到期','已暂停','已过期','模块关闭'];
  wrap.innerHTML=`<div class="picker-search field key-filters">
    <input type="search" aria-label="搜索密钥名称或尾号" placeholder="搜索密钥名称或尾号">
    ${kind==='query'?`<select aria-label="筛选授权范围" data-range><option value="">全部授权范围</option>${Object.entries(scopeNames).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select>`:''}
    <select aria-label="筛选密钥状态" data-state><option value="">全部状态</option>${statuses.map(s=>`<option>${s}</option>`).join('')}</select>
    </div><div class="key-results"></div>`;
  const range=wrap.querySelector('[data-range]'),state=wrap.querySelector('[data-state]'),search=wrap.querySelector('input');
  const counts=new Map(data.accounts.map(a=>[String(a.id),a.alias_count]));
  const total=data.accounts.reduce((n,a)=>n+a.alias_count,0);
  function render() {
    const term=search.value.trim().toLowerCase();
    const rows=data.keys.filter(k=>(!range?.value || range.value===k.scope_type)
      && (!state.value || state.value===keyStateLabel(k,data.enabled)) && (k.name+' '+k.hint).toLowerCase().includes(term))
      .map(k=>{
        const status=keyStateLabel(k,data.enabled);
        const count=k.scope_type==='all'?total:k.scope_type==='aliases'?k.scope.length:k.scope.reduce((n,id)=>n+(counts.get(String(id)) || 0),0);
        const tone=status==='即将到期'?'soon':status==='模块关闭'?'none':apiKeyState(k);
        return `<tr><td><strong>${escapeHtml(k.name)}</strong><small>•••• ${escapeHtml(k.hint)}</small></td>
          <td>${scopeNames[k.scope_type]}<small>${k.scope_type==='accounts'?k.scope.length+' 个母邮箱 · ':''}${count-k.excluded_count} 个子邮箱${Object.keys(k.exclusions).length?' · 已排除 '+k.excluded_count:''}</small></td>
          <td>${k.permissions.map(p=>permissionNames[p]).join('、')}</td>
          <td>${k.calls} 次<small>${formatDate(k.last_used_at)}</small></td>
          <td>${expiryLabel(k.expires_at)}</td>
          <td><span class="key-badge ${tone}">${status}</span></td>
          <td><div class="actions"><button class="btn btn-secondary" data-edit="${k.id}">编辑</button><button class="btn btn-secondary" data-info="${k.id}">管理</button></div></td></tr>`;
      });
    wrap.querySelector('.key-results').innerHTML=table(['名称','授权范围','权限','今日调用 / 最近调用','到期时间','状态','操作'],rows);
    labelTable(wrap);
  }
  search.oninput=state.onchange=render;
  if(range) range.onchange=render;
  render();
}

function openQueryTest() {
  openModal('查询 API 测试', `<form class="integration-form query-test" autocomplete="off">
    <p class="muted">使用所填密钥的权限，计入调用日志和限额。关闭后清除输入和结果。</p>
    <label class="field">查询密钥<input type="password" name="token" autocomplete="off" required placeholder="qry_…"></label>
    <div class="form-grid">
      <label class="field">接口<select name="operation">
        <option value="addresses">邮箱地址列表</option><option value="code">最新有效验证码</option><option value="messages">邮件列表</option>
        <option value="body">邮件正文</option><option value="batch/codes">批量验证码</option>
        <option value="batch/messages">批量邮件</option>
        <option value="key">子邮箱查询密钥</option><option value="batch/keys">批量子邮箱查询密钥</option>
      </select></label>
      <label class="field"><span>子邮箱地址或编号</span><input required name="aliases" placeholder="输入子邮箱地址或编号"></label>
      <label class="field">邮件编号<input name="message" inputmode="numeric" pattern="[1-9][0-9]{0,17}" required></label>
      <label class="field">发件人<input name="sender" maxlength="120" placeholder="可选"></label>
      <label class="field">关键词<input name="keyword" maxlength="120" placeholder="可选"></label>
      <label class="field">起始偏移量<input name="offset" type="number" min="0" max="1000000" value="0" required></label>
      <label class="field">返回条数<input name="limit" type="number" value="10" min="1" max="50" required></label>
      <label class="field">筛选范围<select name="filter">
        <option value="">全部邮件</option><option value="code">仅含有效验证码</option>
        <option value="1">全文搜索 · 近 1 天</option><option value="7">全文搜索 · 近 7 天</option>
        <option value="30">全文搜索 · 近 30 天</option>
      </select></label>
      <label class="field">翻页游标<input name="cursor" placeholder="可选，填入 nextCursor"></label>
    </div>
    <small class="muted">正式响应按授权返回完整 queryKey 和 codeLink，此处仅显示末六位。开启自动生成时，测试请求也会签发链接。</small>
    <button class="btn btn-primary">发送请求</button>
    <pre role="status" class="api-help" hidden></pre>
  </form>`);
  const form = modalRoot.querySelector('form');
  const fields = form.elements;
  const output = form.querySelector('pre');
  const button = form.querySelector('button');
  function toggle(name, show) {
    fields[name].disabled = !show;
    fields[name].parentElement.hidden = !show;
  }
  function display(message) {
    output.hidden = !message;
    output.textContent = message;
  }
  function update() {
    const operation = fields.operation.value;
    const batch = operation.startsWith('batch/');
    const list = operation.endsWith('messages');
    fields.aliases.previousElementSibling.textContent = batch ? '子邮箱地址或编号（逗号分隔）' : '子邮箱地址或编号';
    const addresses = operation === 'addresses';
    const keys = operation === 'key' || operation === 'batch/keys';
    toggle('aliases', !addresses);
    toggle('offset', addresses);
    toggle('message', operation === 'body');
    toggle('sender', !addresses && !keys && operation !== 'body');
    toggle('keyword', !addresses && !keys && operation !== 'body');
    toggle('limit', list || addresses);
    toggle('filter', list);
    toggle('cursor', list);
    for (const option of fields.filter.options) option.disabled = batch && Number(option.value) > 0;
    if (!list || fields.filter.selectedOptions[0].disabled) fields.filter.value = '';
    fields.keyword.required = list && Number(fields.filter.value) > 0;
    display('');
  }
  let pending;
  form.oninput = () => {
    pending?.abort();
    display('');
  };
  fields.operation.onchange = fields.filter.onchange = update;
  update();
  form.onsubmit = async event => {
    event.preventDefault();
    if (button.disabled) return;
    const { token, operation, aliases, message, filter, ...options } = Object.fromEntries(new FormData(form));
    const refs = (aliases || '').trim().split(/[,，\s]+/).filter(Boolean);
    const batch = operation.startsWith('batch/');
    if (!token.trim().startsWith('qry_')) return display('请填写 qry_ 开头的查询密钥');
    if (operation !== 'addresses' && (!refs.length || refs.length > (batch ? 50 : 1) || refs.some(ref => !/^[1-9]\d{0,17}$|^[^@/]+@[^@/]+$/.test(ref)))) {
      return display(batch ? '请填写 1 至 50 个子邮箱地址或编号' : '请填写一个子邮箱地址或编号');
    }
    for (const key of Object.keys(options)) if (!options[key].trim()) delete options[key];
    if (filter === 'code') options.status = 'code';
    else if (filter) Object.assign(options,{fullText:true,searchDays:filter});
    pending = new AbortController();
    const init = { signal:pending.signal, credentials:'omit', cache:'no-store', redirect:'error', headers:{Authorization:'Bearer ' + token.trim()} };
    let path = '/api/v1/query/';
    if (batch) {
      path += operation;
      init.method = 'POST';
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify({aliases:refs,...options});
    } else {
      path += operation === 'addresses' ? 'aliases' : 'aliases/' + encodeURIComponent(refs[0]) + '/' + (message ? 'messages/' + message : operation);
      if (Object.keys(options).length) path += '?' + new URLSearchParams(options);
    }
    button.disabled = true;
    display('正在查询…');
    try {
      const response = await fetch(path,init);
      const result = await response.json();
      const maskKey = (name,value) => ['queryKey','codeLink'].includes(name) && typeof value==='string' ? (name==='codeLink'?'cl_…':'cv_…') + value.slice(-6) : value;
      if (!pending.signal.aborted && form.isConnected) display('HTTP ' + response.status + '\n' + JSON.stringify(result,maskKey,2));
    } catch {
      if (!pending.signal.aborted && form.isConnected) display('请求失败，请检查网络及服务状态');
    } finally {
      pending = null;
      button.disabled = false;
    }
  };
}

async function loadIntegration(kind, selected = 0, errors = false) {
  const section = document.querySelector('#api-' + kind);
  const url = '/api/admin/integrations/' + kind;
  const data = await api(url);
  const [title, description, create, label, note] = integrationLabels[kind];
  const source = kind === 'provider';
  const choices = new Map(data.choices?.map(item => [String(item.id),item.name]));
  const activeAccounts=new Set(data.choices?.filter(a=>a.enabled && !a.pending_auth).map(a=>String(a.id)));
  const valid = key => source ? !key.last_error : apiKeyState(key)==='active';
  const counts = [[source ? '接入来源' : '密钥总数',data.keys.length,'key-round'],[source ? '无异常' : '有效密钥',data.keys.filter(valid).length,'circle-check'],[source ? '今日同步' : '今日调用',data.metrics.calls,'activity'],['今日失败',data.metrics.failed,'triangle-alert']];
  const tabs = [label,source ? '同步日志' : '调用日志',kind === 'query' ? '接口文档' : '接口说明'];
  const rows = source ? data.keys.filter(key=>!errors || key.last_error).map(key => `<tr>
    <td><strong>${escapeHtml(key.name)}</strong><small>${key.custom?'自定义 API':key.graph?'Microsoft Graph':'固定接口 · '+key.last_uid}</small></td>
    <td>${escapeHtml(choices.get(String(key.account_id)))}</td>
    <td>${key.minutes} 分钟</td><td>${formatDate(key.last_used_at)}</td>
    <td><span class="badge">${!data.enabled ? '模块关闭' : !activeAccounts.has(String(key.account_id)) ? '母邮箱停用' : !valid(key) ? '同步失败' : '已启用'}</span></td>
    <td><div class="actions">${key.custom?`<button class="btn btn-secondary" data-custom-edit="${key.id}">编辑</button>`:''}<button class="btn btn-secondary" data-info="${key.id}">查看详情</button></div></td></tr>`) : [];
  const actionLabel = action => action.split('+').map(p=>permissionNames[p] || p).join('＋');
  const logs = data.logs.map(row => `<tr><td>${formatDate(row.created_at)}</td><td>#${escapeHtml(row.target)}</td><td>${escapeHtml(actionLabel(row.action))}</td><td>${escapeHtml(row.detail === 'ok' ? '成功' : row.detail)}</td></tr>`);
  const help = apiHelp[kind] + (source ? '' : '\n\n在密钥列表中选择「编辑」可修改范围和权限，选择「管理」可续期、暂停、恢复、重置或撤销。重置后需更换调用方的密钥。\n使用 Authorization: Bearer <密钥>，请求体为 JSON。列表每页最多 50 条。每个密钥每分钟限 60 次。\n400 参数错误，401 凭据无效或模块关闭，403 权限不足，404 未找到，429 请求过多。');
  const content = [table(['名称','授权范围','同步间隔','最近同步','状态','操作'],rows),table(['时间','对象','操作','结果'],logs),`<pre class="api-help">${escapeHtml(help)}</pre>`];
  section.innerHTML = `<div class="section-head"><div><h2>${title}</h2><p>${description}</p></div><div class="head-actions">
    ${source && errors ? '<button class="btn btn-secondary" data-all>显示全部来源</button>' : ''}${kind === 'query' ? '<button class="btn btn-secondary" data-test-query>接口测试</button>' : ''}<button class="btn btn-secondary" data-switch>${data.enabled ? '关闭模块' : '启用模块'}</button>${source && data.configured ? '<button class="btn btn-secondary" data-fixed>固定接口</button>':''}${source ? '<button class="btn btn-secondary" data-graph>Microsoft Graph</button>' : ''}<button class="btn btn-primary" data-new>＋ ${create}</button></div></div>
    <div class="compact-stats">${counts.map(([name,value,icon]) => `<div class="api-count"><i class="icon" data-lucide="${icon}"></i>${name}<strong>${value}</strong></div>`).join('')}</div>
    <div class="card"><div class="api-tabs">${tabs.map((name,i) => `<button data-api-tab="${i}" aria-pressed="${i===selected}">${name}</button>`).join('')}</div><div class="table-wrap"></div></div>
    <div class="api-note"><i data-lucide="shield-check" class="icon"></i>${note}</div>`;
  const show = i => {
    if (!source && i===0) showKeyList(section,kind,data);
    else section.querySelector('.table-wrap').innerHTML = content[i];
    section.querySelectorAll('[data-api-tab]').forEach((button,index) => button.setAttribute('aria-pressed',index===i));
    labelTable(section);
  };
  show(selected);
  section.onclick = async event => {
    const button = event.target.closest('button');
    if (!button) return;
    try {
      if (button.hasAttribute('data-test-query')) return data.enabled ? openQueryTest() : toastMessage('请先启用查询 API 模块');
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
      if (apiTab === '1') return await loadIntegration(kind,1,errors);
      if (apiTab !== undefined) return show(Number(apiTab));
      if (button.hasAttribute('data-fixed')) return editSource(data);
      if (button.dataset.customEdit) return await editCustomSource(data,button.dataset.customEdit);
      if (button.hasAttribute('data-new')) return source ? await editCustomSource(data) : await editApiKey(kind,data);
      if (button.dataset.edit) return await editApiKey(kind,data,data.keys.find(k=>String(k.id)===button.dataset.edit));
      if (button.hasAttribute('data-switch')) {
        button.disabled = true;
        await api(url, {method:'PATCH',body:JSON.stringify({enabled:!data.enabled})});
        await loadIntegration(kind);
      }
      if (!info) return;
      const key = data.keys.find(k => String(k.id) === info);
      if (!source) return await manageApiKey(kind,data,key);
      openModal(key.name,`<p>下次同步 ${formatDate(key.next_sync)} ${escapeHtml(key.last_error)}</p>
        <p>${escapeHtml(choices.get(String(key.account_id)))}</p><div class="form-actions">${key.custom?'<button class="btn btn-secondary" data-now>立即同步</button>':''}<button class="btn btn-danger">断开来源</button></div>`);
      if(key.custom) modalRoot.querySelector('[data-now]').onclick=async()=>{
        try {
          await api(customSourceUrl+'/'+info+'/sync',{method:'POST'});
          closeModal();
          toastMessage('已加入同步队列');
          await loadIntegration(kind);
        } catch(error) { toastMessage(error.message); }
      };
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
