'use strict';

const customSourceUrl='/api/admin/integrations/provider/custom';

async function editCustomSource(data,id) {
  const source=id ? await api(customSourceUrl+'/'+id) : null;
  const config=source?.config || {method:'GET',auth:'bearer',params:{email:'{email}',limit:'{limit}'},
    fields:{items:'items',id:'id',to:'to',from:'from',subject:'subject',body:'body',date:'receivedAt',code:''}};
  const choices=data.choices.filter(a=>!a.pending_auth || String(a.id)===String(source?.account_id));
  const fields={items:'邮件列表',id:'邮件编号',to:'收件人地址',date:'收件时间',from:'发件人',subject:'邮件主题',body:'邮件正文',code:'验证码'};
  const auths={bearer:'Bearer Token',header:'自定义请求头',basic:'HTTP Basic',query:'URL 查询参数',json:'JSON 密钥（POST）',none:'无需认证'};
  const options=(entries,current)=>Object.entries(entries).map(([k,v])=>`<option value="${k}" ${String(current)===k?'selected':''}>${escapeHtml(v)}</option>`).join('');
  openModal(source?'编辑自定义 API':'接入自定义 API',`<form class="source-editor">
    <div class="grant-sections">
      <div class="source-tabs">
        <button type="button" aria-pressed="true" data-step="0">1　接口配置</button>
        <button type="button" aria-pressed="false" data-step="1">2　字段映射与测试</button>
      </div>
      <div class="form-grid" data-page>
        <label class="field">服务商名称<input name="name" value="${escapeHtml(source?.name)}" required maxlength="80" placeholder="例如 企业邮件服务"></label>
        <label class="field">同步间隔（分钟）<input name="minutes" type="number" required min="1" max="1440" value="${source?.minutes || 5}"></label>
        <label class="field source-wide">接收邮件的母邮箱<select name="account" ${source?'disabled':''}>
          ${options(Object.fromEntries(choices.map(a=>[a.id,a.name])),source?.account_id)}
          ${source?'':'<option value="">＋ 新建 API 专用母邮箱</option>'}
        </select></label>
        <label class="field source-wide" data-email>新母邮箱地址<input type="email" name="email" maxlength="254" placeholder="inbox@example.com"><small>仅通过 API 收信。接入后请在子邮箱管理中添加需要查询的收件地址。</small></label>
        <label class="field source-wide">接口地址<input type="url" name="endpoint" maxlength="2048" value="${escapeHtml(source?.endpoint)}" required placeholder="https://api.example.com/messages"><small>仅限公网 HTTPS 地址，查询参数请在下方填写。</small></label>
        <label class="field">请求方式<select name="method">${options({GET:'GET · 查询参数',POST:'POST · JSON 请求体'},config.method)}</select></label>
        <label class="field">认证方式<select name="auth">${options(auths,config.auth)}</select></label>
        <label class="field" data-header>密钥字段名<input name="authName" maxlength="64" value="${escapeHtml(config.authName)}" placeholder="X-API-Key"></label>
        <label class="field" data-credential><span>API 密钥</span><input type="password" name="secret" maxlength="4096" autocomplete="new-password"></label>
        <small class="source-wide grant-warning" data-query-warning hidden>URL 参数可能被上游记录，服务商支持时优先使用请求头。</small>
        <label class="field source-wide">请求参数（JSON 对象）<textarea name="params" required rows="3" spellcheck="false">${escapeHtml(JSON.stringify(config.params,null,2))}</textarea>
          <small>可用 {email} 代表母邮箱，{limit} 代表条数，{after} 代表已同步的最大编号。密钥请填入认证区。</small>
        </label>
      </div>
      <div class="form-grid" data-page hidden>
        <p class="source-wide muted">列表路径从响应根节点开始，其他字段从每封邮件开始。嵌套字段用点分隔，例如 sender.email 或 to.0.address。</p>
        ${Object.entries(fields).map(([key,label])=>`<label class="field">${label}${['id','to','date'].includes(key)?'（必填）':''}
          <input name="map_${key}" value="${escapeHtml(config.fields[key])}" maxlength="200" ${['id','to','date'].includes(key)?'required':''}
            placeholder="${key==='items'?'根节点是数组时留空':key==='code'?'留空自动提取':key==='date'?'ISO 时间或 Unix 时间戳':'字段路径'}"></label>`).join('')}
        <p class="source-wide muted">测试会向上游请求邮件并检查映射，不保存邮件。保存时会再次测试。请仅使用已获授权的只读接口。</p>
        <div class="source-wide" data-result role="status" hidden></div>
      </div>
    </div>
    <div class="grant-footer"><span class="danger-text" role="alert"></span>
      <button class="btn btn-secondary" type="button" data-back>取消</button>
      <button class="btn btn-secondary" type="button" data-test hidden>测试连接</button>
      <button class="btn btn-primary" type="submit">下一步</button>
    </div>
  </form>`);
  const form=modalRoot.querySelector('.source-editor');
  const modal=form.closest('.modal');
  modal.classList.add('grant-modal');
  const find=s=>form.querySelector(s), inputs=form.elements;
  const pages=[...form.querySelectorAll('[data-page]')];
  const result=find('[data-result]'),alert=find('[role=alert]'),submit=find('[type=submit]'),back=find('[data-back]'),test=find('[data-test]');
  let step=0;
  function toggle() {
    const auth=inputs.auth.value;
    find('[data-email]').hidden=inputs.email.disabled=Boolean(inputs.account.value);
    inputs.email.required=!inputs.email.disabled;
    if(auth==='json') inputs.method.value='POST';
    inputs.method.disabled=auth==='json';
    find('[data-header]').hidden=inputs.authName.disabled=!['header','query','json'].includes(auth);
    inputs.authName.required=!inputs.authName.disabled;
    const credential=find('[data-credential]');
    credential.hidden=inputs.secret.disabled=auth==='none';
    credential.classList.toggle('source-wide',inputs.authName.disabled);
    credential.querySelector('span').textContent=auth==='basic'?'Basic 凭据（用户名:密码）':'API 密钥';
    inputs.secret.required=!source && auth!=='none';
    inputs.secret.placeholder=source?'留空沿用原凭据，变更地址或认证时请重填':'仅用于访问此母邮箱';
    find('[data-query-warning]').hidden=auth!=='query';
  }
  function go(index) {
    step=index;
    pages.forEach((page,i)=>page.hidden=i!==index);
    form.querySelectorAll('[data-step]').forEach((b,i)=>b.setAttribute('aria-pressed',i===index));
    test.hidden=!index;
    back.textContent=index?'上一步':'取消';
    submit.textContent=index?'测试并保存':'下一步';
    alert.textContent='';
    modal.scrollTop=0;
  }
  toggle();
  form.noValidate=true;
  form.oninput=()=>{result.hidden=true;alert.textContent='';};
  inputs.auth.onchange=()=>{
    inputs.secret.value='';
    toggle();
  };
  inputs.account.onchange=toggle;
  const check=i=>{
    for(const field of pages[i].querySelectorAll('input,select,textarea')) {
      if(!field.checkValidity()) {go(i);field.reportValidity();return false;}
    }
    return true;
  };
  back.onclick=()=>step ? go(0) : closeModal();
  find('[data-step="0"]').onclick=()=>go(0);
  find('[data-step="1"]').onclick=()=>send(false,true);
  test.onclick=()=>send(true);
  form.onsubmit=e=>{e.preventDefault();send(false);};
  async function send(testOnly,next=false) {
    if(submit.disabled || !check(0)) return;
    let params;
    try { params=JSON.parse(inputs.params.value); }
    catch { go(0);alert.textContent='请求参数不是有效 JSON';return; }
    if(!step || next) return go(1);
    if(!check(1)) return;
    const payload={id:source?.id,revision:source?.revision,name:inputs.name.value,minutes:inputs.minutes.value,
      account:inputs.account.value,email:inputs.email.value,endpoint:inputs.endpoint.value,secret:inputs.secret.disabled?'':inputs.secret.value,
      config:{method:inputs.method.value,auth:inputs.auth.value,authName:inputs.authName.value,params,
        fields:Object.fromEntries(Object.keys(fields).map(key=>[key,inputs['map_'+key].value]))}};
    const buttons=[...form.querySelectorAll('button')];
    buttons.forEach(b=>b.disabled=true);
    pages.forEach(page=>page.inert=true);
    alert.textContent='';
    result.hidden=false;
    result.textContent='正在检查连接与字段映射…';
    try {
      const response=await api(customSourceUrl+(testOnly?'/test':''),{method:'POST',body:JSON.stringify(payload)});
      if(testOnly) {
        result.textContent=response.count ? `测试成功 · 已解析 ${response.count} 封邮件 · ${response.incremental?'增量同步':'轮询去重'}` : '接口返回空列表，连接成功。请在有邮件时再次验证字段映射。';
        result.scrollIntoView({block:'nearest'});
        return;
      }
      if(form.isConnected) closeModal();
      toastMessage(data.enabled?'已保存并加入同步队列':'已保存，请启用第三方 API 模块');
      await loadState();
    } catch(error) {
      result.hidden=true;
      if(form.isConnected) alert.textContent=error.message;
      else toastMessage(error.message);
    } finally {
      buttons.forEach(b=>b.disabled=false);
      pages.forEach(page=>page.inert=false);
    }
  }
}
