'use strict';

const scopeNames = {aliases:'指定子邮箱',accounts:'指定母邮箱',all:'全部邮箱'};
const permissionHelp = {
  codeLink:'在已授权的查询结果中附带独立取码链接，持有人可持续读取验证码',
  autoCodeLink:'首次查询时为从未签发的邮箱生成链接，撤销后仅管理员可重新签发',
  aliasKey:'已授权的地址、验证码和邮件接口将同时返回 cv_ 密钥，也支持单独获取',
  address:'获取授权子邮箱的地址和编号',code:'获取有效的邮件验证码',list:'查看发件人、主题和收件时间',body:'读取邮件内容与摘要，配合列表可全文检索',
  create:'登记已有子邮箱地址',label:'更新子邮箱的说明',toggle:'更改子邮箱可用状态',delete:'移除子邮箱记录',import:'一次添加多个子邮箱',
  accountStatus:'更改母邮箱可用状态',accountCreate:'登记预授权的母邮箱',accountImport:'批量登记预授权的母邮箱',
  accountEdit:'修改母邮箱的说明',accountDelete:'删除已停用的空母邮箱'
};

function showApiToken(token) {
  openModal('请保存 API 密钥','<p>完整密钥仅显示一次，请妥善保管。</p><div class="secret-box">'+escapeHtml(token)+'</div><button type="button" class="btn btn-primary">复制密钥</button>');
  modalRoot.querySelector('.btn-primary').onclick=async()=>{
    try { await navigator.clipboard.writeText(token); toastMessage('已复制'); }
    catch { toastMessage('请手动复制密钥'); }
  };
}

function keyStateLabel(key,enabled) {
  const status = apiKeyState(key);
  if(status!=='active') return authNames[status];
  if(!enabled) return '模块关闭';
  return key.expires_at && Date.parse(key.expires_at)-Date.now()<=7*86400000 ? '即将到期' : '已启用';
}

function coveredItems(kind, aliases, accounts, type, scope) {
  const selected = new Set(scope.map(String));
  if(kind==='manage') return accounts.filter(a=>selected.has(String(a.id)));
  if(type==='all') return aliases;
  return aliases.filter(a=>selected.has(String(type==='accounts'?a.parent:a.id)));
}

function grantReview(kind, data, payload, original, links, expiration) {
  const {scopeType,scope,permissions} = payload;
  const covered=(type,ids)=>coveredItems(kind,data.directory,data.accounts,type,ids);
  const base=covered(scopeType,scope);
  const blocked=exclusionMatcher(payload.exclusions);
  const previous=exclusionMatcher(original?.exclusions);
  const next=base.filter(a=>!blocked(a));
  const before=original ? covered(original.scope_type,original.scope).filter(a=>!previous(a)) : [];
  const previousIds=new Set(before.map(x=>x.id));
  const nextIds=new Set(next.map(x=>x.id));
  const additions=next.filter(x=>!previousIds.has(x.id));
  const removals=before.filter(x=>!nextIds.has(x.id));
  const changes=(title,items)=>items.length ? `<details class="grant-changes">
    <summary>${title}（${items.length}）</summary>
    <div class="grant-directory">${items.slice(0,500).map(a=>'<div>'+escapeHtml(a.name)+'</div>').join('')}
    ${items.length>500?'<small>仅展示前 500 个邮箱</small>':''}</div></details>` : '';
  const duplicates=next.filter(x=>links(x).some(k=>k.id!==original?.id && apiKeyState(k)==='active')).length;
  const labels=values=>values.map(p=>permissionNames[p]).join('、') || '无';
  const units=kind==='query' ? '子邮箱' : '母邮箱';
  const facts=[
    ['密钥名称',payload.name],
    ['授权范围',(original && original.scope_type!==scopeType ? scopeNames[original.scope_type]+' → ' : '')+scopeNames[scopeType]],
    [units+'数量',original ? `${before.length} → ${next.length}（新增 ${additions.length}，移除 ${removals.length}）` : next.length+' 个'],
    ['授权权限',labels(permissions)]
  ];
  if (payload.exclusions) {
    const {aliases,accounts,exact,contains,distribution}=payload.exclusions;
    const summary=[
      exact.length?'备注等于 '+exact.join('、'):'',
      contains.length?'备注包含 '+contains.join('、'):'',
      aliases.length?'指定子邮箱 '+aliases.length+' 个':'',
      accounts.length?'指定母邮箱 '+accounts.length+' 个':'',
      distribution ? (distribution==='distributed'?'已分发':'未分发') : ''
    ].filter(Boolean);
    facts.push(['排除规则',summary.join(' / ') || '无'],['已排除',(base.length-next.length)+' 个，实际授权 '+next.length+' 个']);
  }
  if (payload.codeLinkOrigin) facts.push(['取码站点',payload.codeLinkOrigin]);
  if (original) {
    const outgoing=original.permissions.filter(p=>!permissions.includes(p));
    const incoming=permissions.filter(p=>!original.permissions.includes(p));
    if (incoming.length) facts.push(['新增权限',labels(incoming)]);
    if (outgoing.length) facts.push(['移除权限',labels(outgoing)]);
    facts.push(['当前状态',keyStateLabel(original,data.enabled)]);
  }
  if(payload.allowedEmails) facts.push(['预授权地址',payload.allowedEmails]);
  facts.push(['有效期',original ? expiryLabel(original.expires_at)+(payload.expiry ? ' → '+expiration.preview() : '（保持不变）') : expiration.preview()]);
  return `<dl class="grant-facts">${facts.map(([k,v])=>'<dt>'+k+'</dt><dd>'+escapeHtml(v)+'</dd>').join('')}</dl>
    ${changes(original?'查看新增邮箱':'查看授权邮箱',additions)}${changes('查看移除邮箱',removals)}
    ${changes('查看已排除邮箱',base.filter(a=>blocked(a)))}
    ${scopeType!=='aliases'?'<p class="muted">'+scopeHints[scopeType]+'</p>':''}
    ${permissions.includes('codeLink') ? '<p class="grant-warning">平台可保存取码链接。关闭 API 授权不会收回已有链接，停止共享时还需在子邮箱撤销链接。</p>':''}
    ${permissions.includes('aliasKey') ? '<p class="grant-warning">平台调用已授权的地址、验证码和邮件接口时会自动收到子邮箱密钥，可直接在前台查看邮件与验证码。撤销 API 授权不会作废已获取的密钥。如需收回，请先撤销授权，再重置对应子邮箱密钥。</p>' : ''}
    ${duplicates ? '<p class="grant-warning">有 '+duplicates+' 个'+units+'已授权给其他有效密钥，确认后将保留多份授权。</p>':''}
    ${original ? '<p class="muted">本次修改保留原密钥。保存后，后续请求按新权限校验。</p>':''}`;
}

async function editApiKey(kind,data,original) {
  const query = kind==='query';
  const url='/api/admin/integrations/'+kind;
  const title=original?'编辑'+integrationLabels[kind][3]:integrationLabels[kind][2];
  openModal(title,'<p role="status">正在加载授权邮箱…</p>');
  const pending=modalRoot.querySelector('[role=status]');
  let aliases;
  try { aliases=query ? await loadGrantDirectory(data) : []; }
  catch(error) {
    if(pending.isConnected) pending.textContent=error.message;
    return;
  }
  if(!pending.isConnected) return;
  const links=grantIndex(data.keys,aliases);
  const type=original?.scope_type || (query?'aliases':'accounts');
  const scopeOptions=Object.entries(scopeNames).map(([value,label])=>
    `<option value="${value}" ${type===value?'selected':''}>${label}</option>`).join('');
  const permissions=data.permissions.map(p=>`<label><input type="checkbox" name="permissions" value="${p}" ${original?.permissions.includes(p)?'checked':''}>
    <span><strong>${permissionNames[p]}</strong><small>${!query && p==='list'?'查看母邮箱和子邮箱列表':permissionHelp[p]}</small></span></label>`).join('');
  const modal=pending.closest('.modal');
  modal.classList.add('grant-modal');
  pending.parentElement.innerHTML=`<form class="key-editor">
    <div class="grant-sections">
      <div class="form-grid">
        <label class="field">密钥名称<input name="name" maxlength="80" required placeholder="例如：通知服务" value="${escapeHtml(original?.name)}"></label>
        ${query?`<label class="field">授权范围<select name="scopeType">${scopeOptions}</select></label>`:'<p class="muted">按指定母邮箱授权，包含其下所有子邮箱。</p>'}
      </div>
      <p class="muted" data-hint></p><div data-picker></div>
      ${query?'<div data-exclusions></div>':''}
      <div data-expiry></div>
      <div><strong>访问权限</strong><div class="grant-options">${permissions}</div></div>
      ${query?`<label class="field" data-link-origin hidden>取码站点<input type="url" name="codeLinkOrigin" maxlength="512" value="${escapeHtml(original?.code_link_origin || location.origin)}"><small>填写本系统对外使用的 HTTPS 地址，仅包含域名和可选端口。</small></label>`:`<label class="field" data-allowed hidden>预授权母邮箱地址（每行一个，最多 50 个）<textarea name="allowedEmails">${escapeHtml(original?.allowed_emails.join('\n'))}</textarea></label>`}
      <small class="muted">${integrationLabels[kind][4]}</small>
    </div>
    <div data-review hidden></div>
    <div class="grant-footer"><span role="alert" class="danger-text"></span>
      <button class="btn btn-secondary" type="button" data-back>取消</button>
      <button class="btn btn-primary" type="submit">核对授权</button>
    </div>
  </form>`;
  const form=modal.querySelector('form');
  const expiry=mountExpiry(form.querySelector('[data-expiry]'),original?.expires_at);
  const picker=form.querySelector('[data-picker]');
  const selected={[type]:original?.scope || []};
  function scopeType(){ return form.elements.scopeType?.value || 'accounts'; }
  const exclusions=query ? mountExclusions(form.querySelector('[data-exclusions]'),aliases,data.accounts,
    original?.exclusions,()=>coveredItems(kind,aliases,data.accounts,scopeType(),[...selected[scopeType()]])) : null;
  function choose(){
    const t=scopeType();
    const hint=form.querySelector('[data-hint]');
    hint.textContent=query ? scopeHints[t] : '选择母邮箱，新增或导入母邮箱时可只填预授权地址。';
    hint.className=t==='all'?'grant-warning':'muted';
    picker.hidden=t==='all';
    if(!picker.hidden) selected[t]=mailboxPicker(picker,t==='aliases'?aliases:data.accounts,
      {initial:[...(selected[t] || [])],accounts:t==='aliases'?data.accounts:[],links,onChange:exclusions?.update});
    else {picker.replaceChildren();selected.all=[];}
    exclusions?.update();
  }
  if(query) {
    form.elements.scopeType.onchange=choose;
    const read=form.querySelector('[value="codeLink"]');
    const auto=form.querySelector('[value="autoCodeLink"]');
    const syncLinks=()=>{
      if (!read.checked) auto.checked=false;
      auto.disabled=!read.checked;
      form.querySelector('[data-link-origin]').hidden=!read.checked;
      form.elements.codeLinkOrigin.disabled=!read.checked;
      form.elements.codeLinkOrigin.required=read.checked;
    };
    read.onchange=syncLinks;
    syncLinks();
  }
  else {
    const updateAllowed=()=>{
      const field=form.querySelector('[data-allowed]');
      field.hidden=!form.querySelector('[value="accountCreate"]:checked,[value="accountImport"]:checked');
      form.elements.allowedEmails.disabled=field.hidden;
      form.elements.allowedEmails.required=!field.hidden;
    };
    form.querySelector('.grant-options').onchange=updateAllowed;
    updateAllowed();
  }
  choose();
  const review=form.querySelector('[data-review]'), edit=form.querySelector('.grant-sections');
  const submit=form.querySelector('[type=submit]'), back=form.querySelector('[data-back]'), alert=form.querySelector('[role=alert]');
  let payload=null;
  function stage(check) {
    edit.hidden=check;
    review.hidden=!check;
    modal.querySelector('h2').textContent=check?'确认授权':title;
    submit.textContent=check?(original?'确认保存':'生成密钥'):'核对授权';
    back.textContent=check?'返回修改':'取消';
    alert.textContent='';
    modal.scrollTop=0;
  }
  back.onclick=()=>{if(!payload)return closeModal();payload=null;stage(false);};
  form.onsubmit=async event=>{
    event.preventDefault();
    if(submit.disabled) return;
    if(!payload) {
      const fields=new FormData(form);
      const permissions=fields.getAll('permissions');
      const scope=[...selected[scopeType()]];
      const allowedEmails=fields.get('allowedEmails')?.trim();
      if(!fields.get('name').trim()) return alert.textContent='请填写密钥名称';
      if(!scope.length && scopeType()!=='all' && !allowedEmails) return alert.textContent='请选择授权邮箱';
      if(!permissions.length) return alert.textContent='请至少选择一项权限';
      if (permissions.includes('codeLink')) {
        if (!permissions.some(p=>!['autoCodeLink','codeLink'].includes(p))) return alert.textContent='请同时选择读取邮箱地址等查询权限';
        if (!/^https:\/\/[^/?#@\\\s]+\/?$/i.test(fields.get('codeLinkOrigin'))) return alert.textContent='请填写 HTTPS 取码站点，不包含路径';
      }
      if(expiry.preview()==='期限无效') return alert.textContent='请检查有效期';
      const rules=exclusions?.read();
      if (rules && [rules.exact,rules.contains].some(words=>words.length>100 || words.some(term=>term.length>80))) {
        return alert.textContent='每种备注规则最多 100 个关键词，每个最多 80 个字符';
      }
      payload={exclusions:rules,codeLinkOrigin:fields.get('codeLinkOrigin') || undefined,name:fields.get('name').trim(),scopeType:scopeType(),scope,permissions,allowedEmails,
        expiry:expiry.read(),revision:original?.revision};
      if (payload.scopeType==='aliases') {
        payload.bindings=Object.fromEntries(aliases.filter(a=>selected.aliases.has(String(a.id))).map(a=>[a.id,a.binding]));
      }
      review.innerHTML=grantReview(kind,data,payload,original,links,expiry);
      stage(true);
      return;
    }
    submit.disabled=back.disabled=true;
    modal.setAttribute('aria-busy','true');
    try {
      const response=await api(url+(original?'/'+original.id:''),{method:original?'PATCH':'POST',body:JSON.stringify(payload)});
      modal.removeAttribute('aria-busy');
      if(form.isConnected) {
        closeModal();
        if(response.token) showApiToken(response.token);
        else toastMessage('授权已更新');
      }
      await loadIntegration(kind);
    } catch(error) {
      alert.textContent=error.message;
      modal.removeAttribute('aria-busy');
      submit.disabled=back.disabled=false;
    }
  };
}

async function manageApiKey(kind,data,key) {
  const query=kind==='query';
  const url='/api/admin/integrations/'+kind+'/'+key.id;
  const aliases=query ? await loadGrantDirectory(data) : [];
  const blocked=exclusionMatcher(key.exclusions);
  const base=coveredItems(kind,aliases,data.accounts,key.scope_type,key.scope);
  const items=base.filter(a=>!blocked(a));
  const parents=key.scope_type==='accounts' ? coveredItems('manage',[],data.accounts,'accounts',key.scope) : [];
  openModal(key.name,`<dl class="grant-facts">
    <dt>密钥状态</dt><dd>•••• ${escapeHtml(key.hint)} · ${keyStateLabel(key,data.enabled)}${key.paused && apiKeyState(key)==='expired'?'（已暂停）':''}</dd>
    <dt>有效期至</dt><dd>${expiryLabel(key.expires_at)}</dd>
    <dt>今日调用</dt><dd>${key.calls} 次 · 最近调用 ${formatDate(key.last_used_at)}</dd>
    ${key.code_link_origin?'<dt>取码站点</dt><dd>'+escapeHtml(key.code_link_origin)+'</dd>':''}
    <dt>权限</dt><dd>${key.permissions.map(p=>permissionNames[p]).join('、')}</dd>
    <dt>范围</dt><dd>${scopeNames[key.scope_type]} · ${items.length} 个${query?'子邮箱':'母邮箱'}
      ${query && parents.length?'<br>'+escapeHtml(parents.map(p=>p.name).join('、')):''}</dd>
    ${query?'<dt>已排除</dt><dd>'+(base.length-items.length)+' 个子邮箱 · 可在编辑授权中查看与修改</dd>':''}
    ${key.allowed_emails.length?'<dt>预授权地址</dt><dd>'+escapeHtml(key.allowed_emails.join('、'))+'</dd>':''}</dl>
    <p class="muted">${scopeHints[key.scope_type]}</p>
    <div class="field"><input type="search" placeholder="在授权范围内搜索邮箱或备注" aria-label="在授权范围内搜索邮箱或备注"></div>
    <div class="grant-directory"></div>
    <div class="form-actions grant-actions">
      <button class="btn btn-secondary" data-op="edit">编辑授权</button>
      <button class="btn btn-secondary" data-op="renew">续期</button>
      <button class="btn btn-secondary" data-op="${key.paused?'resume':'pause'}">${key.paused?'恢复':'暂停'}</button>
      <button class="btn btn-secondary" data-op="reset">重置密钥</button>
      <button class="btn btn-danger" data-op="revoke">撤销密钥</button>
    </div>`);
  const search=modalRoot.querySelector('input');
  const directory=modalRoot.querySelector('.grant-directory');
  search.oninput=()=>{
    const term=search.value.trim().toLowerCase();
    const found=items.filter(a=>(a.name+' '+(a.label || '')).toLowerCase().includes(term));
    directory.innerHTML=found.slice(0,100).map(a=>`<div>${escapeHtml(a.name)} <small>${escapeHtml(a.label)}</small></div>`).join('') || '暂无匹配邮箱';
    if(found.length>100) directory.insertAdjacentHTML('beforeend','<small>仅显示前 100 个，请搜索缩小范围。</small>');
  };
  search.oninput();
  async function save(action,expiry) {
    const controls=modalRoot.querySelectorAll('button');
    const dialog=modalRoot.querySelector('.modal');
    dialog.setAttribute('aria-busy','true');
    controls.forEach(b=>b.disabled=true);
    try {
      const response=await api(url,{method:action==='revoke'?'DELETE':'PATCH',body:JSON.stringify({action,revision:key.revision,expiry})});
      dialog.removeAttribute('aria-busy');
      closeModal();
      if(response.token) showApiToken(response.token);
      else toastMessage({pause:'已暂停',resume:'已解除暂停',renew:'已更新有效期',revoke:'已撤销密钥'}[action]);
      await loadIntegration(kind);
    } catch(error) {
      dialog.removeAttribute('aria-busy');
      controls.forEach(b=>b.disabled=false);
      toastMessage(error.message);
    }
  }
  modalRoot.querySelector('.grant-actions').onclick=async event=>{
    const action=event.target.closest('button')?.dataset.op;
    if(!action) return;
    if(action==='edit') return editApiKey(kind,data,key);
    if(action==='renew') {
      openModal('续期 · '+key.name,`<form><div data-expiry></div><p class="muted">续期保留原密钥和暂停状态。</p>
        <div class="form-actions"><button class="btn btn-primary">确认续期</button></div></form>`);
      const expiry=mountExpiry(modalRoot.querySelector('[data-expiry]'),key.expires_at,true);
      modalRoot.querySelector('form').onsubmit=e=>{
        e.preventDefault();
        if(expiry.preview()==='期限无效') return toastMessage('请检查有效期');
        save('renew',expiry.read());
      };
      return;
    }
    const warnings={reset:'重置后原密钥立即失效，需要更换调用方的密钥。',revoke:'撤销后此密钥将永久失效，无法恢复。',pause:'暂停后，此密钥将不能继续调用接口。'};
    if(warnings[action] && !confirm(key.name+' · '+warnings[action]+'确认继续？')) return;
    await save(action);
  };
}
