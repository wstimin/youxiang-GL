'use strict';

function mountExclusions(host, aliases, accounts, initial={}, getScope) {
  const terms = name => (initial[name] || []).join('\n');
  host.innerHTML = `<details class="exclusion-panel">
    <summary>排除设置 <span data-rule-count></span></summary>
    <div class="exclusion-fields">
      <p class="muted">命中任意一条就排除。规则只影响这把查询 API 密钥，保存后生效。</p>
      <div class="form-grid">
        <label class="field">子邮箱备注 · 包含<textarea rows="2" data-terms="contains" placeholder="例如 自用，测试"></textarea></label>
        <label class="field">子邮箱备注 · 精确匹配<textarea rows="2" data-terms="exact" placeholder="例如 已出售"></textarea></label>
      </div>
      <small class="muted">多个备注用逗号或换行分隔。忽略大小写，不匹配分发备注。新增或修改备注后自动判断。</small>
      <label class="field">按分发状态排除<select data-distribution>
        <option value="">不限状态</option><option value="distributed">排除已分发</option>
        <option value="undistributed">排除未分发</option>
      </select></label>
      <details><summary>指定子邮箱 / 批量粘贴 <span data-alias-count></span></summary>
        <p class="muted">勾选要排除的子邮箱，或批量粘贴现有邮箱地址进行匹配。取消勾选可移除此项排除。</p>
        <div data-block-aliases></div>
      </details>
      <details><summary>按母邮箱排除 <span data-account-count></span></summary>
        <p class="muted">排除所选母邮箱下现有和未来新增、转入的子邮箱。</p>
        <div data-block-accounts></div>
      </details>
      <button type="button" class="btn btn-secondary" data-reset-rules>清空排除规则</button>
    </div>
  </details>
  <div class="exclusion-counts" aria-live="polite"></div>
  <details class="grant-changes" data-preview><summary>查看已排除邮箱</summary>
    <label class="field"><input type="search" placeholder="搜索已排除邮箱或备注" aria-label="搜索已排除邮箱或备注"></label>
    <div class="grant-directory"></div>
  </details>`;
  const find = selector=>host.querySelector(selector);
  const distribution = find('[data-distribution]');
  const preview = find('[data-preview]');
  const search = preview.querySelector('input');
  const exact = find('[data-terms=exact]');
  const contains = find('[data-terms=contains]');
  exact.value=terms('exact');
  contains.value=terms('contains');
  distribution.value=initial.distribution || '';
  const words = input=>[...new Set(input.value.split(/[,，\n]/).map(w=>w.trim().toLowerCase()).filter(Boolean))];
  let blockedAliases, blockedAccounts, excluded=[];
  function pickers(rules) {
    const ids = (rows,list=[])=>{
      const known=new Set(rows.map(row=>String(row.id)));
      return list.filter(id=>known.has(id));
    };
    blockedAliases=mailboxPicker(find('[data-block-aliases]'),aliases,{accounts,initial:ids(aliases,rules.aliases),onChange:update});
    blockedAccounts=mailboxPicker(find('[data-block-accounts]'),accounts,{initial:ids(accounts,rules.accounts),onChange:update});
  }
  function read() {
    const rules={aliases:[...blockedAliases],accounts:[...blockedAccounts],exact:words(exact),contains:words(contains)};
    if (distribution.value) rules.distribution=distribution.value;
    return rules;
  }
  function showExcluded() {
    if (!preview.open) return;
    const term=search.value.trim().toLowerCase();
    const found=excluded.filter(({row})=>(row.name+' '+row.label).toLowerCase().includes(term));
    const entries=found.slice(0,100).map(({row,reason})=>
      `<div>${escapeHtml(row.name)} <small>${escapeHtml(row.label)} · ${reason}</small></div>`).join('');
    preview.querySelector('.grant-directory').innerHTML=entries
      ? entries + (found.length>100?'<small>仅显示前 100 个，请搜索缩小范围。</small>':'')
      : '暂无匹配邮箱';
  }
  function update() {
    const rules=read();
    const match=exclusionMatcher(rules);
    const scope=getScope();
    excluded=[];
    for (const row of scope) {
      const reason=match(row);
      if (reason) excluded.push({row,reason});
    }
    const count=rules.aliases.length+rules.accounts.length+rules.contains.length+rules.exact.length+Number(Boolean(rules.distribution));
    find('[data-rule-count]').textContent=count?'已设置 '+count+' 项':'可选';
    find('[data-alias-count]').textContent='已选 '+rules.aliases.length;
    find('[data-account-count]').textContent='已选 '+rules.accounts.length;
    find('.exclusion-counts').textContent='范围内 '+scope.length+' · 已排除 '+excluded.length+' · 实际授权 '+(scope.length-excluded.length);
    preview.hidden=!excluded.length;
    showExcluded();
  }
  pickers(initial);
  exact.oninput=contains.oninput=distribution.onchange=update;
  search.oninput=preview.ontoggle=showExcluded;
  search.onkeydown=e=>{if (e.key==='Enter') e.preventDefault();};
  find('[data-reset-rules]').onclick=()=>{
    exact.value=contains.value=distribution.value=search.value='';
    pickers({});
    update();
  };
  return {read,update};
}
