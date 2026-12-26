'use strict';

function expiryLabel(value) {
  return value ? formatDate(value) : '永久';
}

function mountExpiry(host, current, renew = false) {
  const editing = current !== undefined && !renew;
  const extend = renew && current && Date.parse(current)>Date.now();
  const presets = [['days',7,'7 天'],['days',30,'30 天'],['months',3,'3 个月'],['months',6,'半年'],['years',1,'1 年'],['never',0,'永久'],['custom',0,'自定义']];
  if (editing) presets.unshift(['keep',0,'保持原期限']);
  host.classList.add('expiry-picker');
  host.innerHTML = `<div class="picker-heading"><strong>密钥有效期</strong>${current !== undefined ? '<small>当前到期时间 '+expiryLabel(current)+'</small>' : ''}</div>
    <div class="pick-line">${presets.map(([unit,value,title])=>`<button type="button" data-term="${unit}" data-value="${value}">${title}</button>`).join('')}</div>
    <div class="expiry-custom field">
      ${extend ? '<select aria-label="续期起点" data-start><option value="extend">从原到期日续期</option><option value="now">从现在重新计算</option></select>' : ''}
      <input aria-label="自定义期限" type="number" step="1" min="1" value="30" required>
      <select aria-label="期限单位" data-unit><option value="days">天</option><option value="months">月</option><option value="years">年</option></select>
    </div><small data-estimate aria-live="polite"></small>`;
  const number = host.querySelector('input');
  const units = host.querySelector('[data-unit]');
  const mode = host.querySelector('[data-start]');
  const custom = host.querySelector('.expiry-custom');
  const estimate = host.querySelector('[data-estimate]');
  let unit = editing ? 'keep' : 'days';
  let manual = false;
  function read() {
    if (unit==='keep') return undefined;
    if (unit==='never') return {unit};
    return {unit,value:number.valueAsNumber,offset:-new Date().getTimezoneOffset(),extend:mode?.value==='extend'};
  }
  function preview() {
    const term = read();
    if (!term) return '保持不变';
    const date = expiryDate(term,term.extend ? current : new Date());
    return date===undefined ? '期限无效' : expiryLabel(date);
  }
  function draw() {
    custom.hidden = number.disabled = unit==='never' || unit==='keep';
    for (const button of host.querySelectorAll('[data-term]')) {
      button.setAttribute('aria-pressed',manual ? button.dataset.term==='custom' : unit===button.dataset.term && (custom.hidden || Number(button.dataset.value)===number.valueAsNumber));
    }
    estimate.textContent = '预计到期时间 · '+preview();
  }
  host.onclick = event => {
    const button = event.target.closest('[data-term]');
    if (!button) return;
    manual = button.dataset.term==='custom';
    unit = manual ? units.value : button.dataset.term;
    if (Number(button.dataset.value)) {
      units.value = unit;
      number.value = button.dataset.value;
    }
    draw();
    if (manual) number.focus();
  };
  host.oninput = event => {
    if (event.target!==mode) manual=true;
    unit = units.value;
    draw();
  };
  draw();
  return {read,preview};
}

const apiKeyState = key => key.expires_at && Date.parse(key.expires_at)<=Date.now() ? 'expired' : key.paused ? 'paused' : 'active';
const authNames = {active:'已授权',none:'未授权',expired:'已过期',paused:'已暂停'};

async function loadGrantDirectory(data) {
  if (data.directory) return data.directory;
  const aliases = [];
  let after = 0;
  do {
    const page = await api('/api/admin/integrations/query/choices?after='+after);
    aliases.push(...page.items);
    after = page.next;
  } while (after);
  data.directory = aliases;
  return aliases;
}

function exclusionMatcher(rules={}) {
  const aliases = new Set(rules.aliases);
  const accounts = new Set(rules.accounts);
  const exact = new Set(rules.exact);
  return item => {
    const label = (item.label || '').trim().toLowerCase();
    if (aliases.has(String(item.id))) return '指定子邮箱';
    if (accounts.has(String(item.parent))) return '所属母邮箱';
    if (exact.has(label)) return '备注精确匹配';
    if (rules.contains?.some(term=>label.includes(term))) return '备注包含关键词';
    if (rules.distribution === (item.distributed?'distributed':'undistributed')) return item.distributed?'已分发':'未分发';
    return '';
  };
}

// Index grants once. Matching a row only checks its ID, parent and global grants.
function grantIndex(keys, aliases) {
  const exclusions = new Map(keys.map(k=>[k,exclusionMatcher(k.exclusions)]));
  const groups = {aliases:new Map(),accounts:new Map()};
  const global = [];
  for (const key of keys) {
    if (key.scope_type==='all') global.push(key);
    else for (const id of key.scope) {
      const group = groups[key.scope_type];
      if (!group.has(String(id))) group.set(String(id),[]);
      group.get(String(id)).push(key);
    }
  }
  const inherited = new Map();
  for (const alias of aliases) {
    const direct = groups.aliases.get(String(alias.id));
    if (!direct) continue;
    const parent = String(alias.parent);
    if (!inherited.has(parent)) inherited.set(parent,new Set());
    for (const key of direct) if (!exclusions.get(key)(alias)) inherited.get(parent).add(key);
  }
  function links(item) {
    const id = String(item.id);
    const own = item.parent ? groups.aliases.get(id) : inherited.get(id);
    const candidates = [...global,...(groups.accounts.get(String(item.parent || id)) || []),...(own || [])];
    return candidates.filter(k=>item.parent ? !exclusions.get(k)(item) : !k.exclusions?.accounts?.includes(id));
  }
  return links;
}

function mailboxPicker(host, items, {accounts=[], initial=[], links, limit=500, onChange}={}) {
  const ids = new Set(initial.map(String));
  const rows = items.map(item => {
    const keys = links ? links(item) : [];
    const active = keys.filter(key=>apiKeyState(key)==='active').length;
    const status = active ? 'active' : !keys.length ? 'none' : keys.some(k=>k.paused && apiKeyState(k)==='paused') ? 'paused' : 'expired';
    return {id:String(item.id), item, status, active, keys, text:(item.name+' '+(item.label || '')).toLowerCase()};
  });
  const pageSize = 12;
  let page = 0, matches = rows;
  host.classList.add('mail-picker');
  host.innerHTML = `<div class="picker-search field"><input type="search" placeholder="搜索邮箱或备注" aria-label="搜索邮箱或备注">
    ${accounts.length ? '<select aria-label="所属母邮箱" data-parent><option value="">全部母邮箱</option>'+accounts.map(a=>`<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('')+'</select>' : ''}
    ${links ? '<select aria-label="授权状态" data-status><option value="">全部授权状态</option>'+Object.entries(authNames).map(([value,text])=>`<option value="${value}">${text}</option>`).join('')+'</select>' : ''}
    </div>
    <div class="picker-tools">
      <button type="button" data-pick="all">全选结果</button><button type="button" data-pick="reverse">反选</button>
      ${links ? '<button type="button" data-pick="unused">选未授权</button>' : ''}
      <button type="button" data-pick="clear">清空</button><button type="button" data-pick="paste">批量粘贴</button>
      <label><input type="checkbox" data-only> 仅看已选</label>
    </div>
    <div class="field paste-area" hidden><textarea rows="2" placeholder="粘贴邮箱地址，用空格、逗号或换行分隔" aria-label="粘贴邮箱地址"></textarea><button type="button" class="btn btn-secondary" data-pick="apply">匹配并勾选</button></div>
    <div class="pick-feedback" role="status"></div><div class="pick-rows"></div>
    <div class="picker-foot"><strong></strong><div>
      <button type="button" aria-label="上一页" data-pick="prev">‹</button><span></span><button type="button" aria-label="下一页" data-pick="next">›</button>
    </div></div>`;
  const find = selector => host.querySelector(selector);
  const box = find('.pick-rows'), note = find('.pick-feedback'), only = find('[data-only]');
  const search = find('[type=search]'), parent = find('[data-parent]'), state = find('[data-status]');
  function updateCount() {
    find('.picker-foot strong').textContent = '已选 '+ids.size+' · 匹配 '+matches.length+' / '+rows.length;
  }
  function filter() {
    const term = search.value.trim().toLowerCase();
    matches = rows.filter(r=>(!only.checked || ids.has(r.id)) && (!state?.value || state.value===r.status)
      && (!parent?.value || String(r.item.parent)===parent.value) && r.text.includes(term));
    page = 0;
    draw();
  }
  function draw() {
    const pages = Math.max(1,Math.ceil(matches.length/pageSize));
    page = Math.max(0,Math.min(pages-1,page));
    const visible = matches.slice(page*pageSize,(page+1)*pageSize);
    box.innerHTML = visible.map(({id,item,status,active,keys},index)=>`<div class="pick-row">
      <label><input type="checkbox" data-item value="${id}" ${ids.has(id)?'checked':''}>
        <span>${escapeHtml(item.name)}${item.label ? '<small>'+escapeHtml(item.label)+'</small>' : ''}</span>
      </label>
      ${links ? `<button type="button" class="key-badge ${status}" data-linked="${index}" ${keys.length?'':'disabled'}>${authNames[status]}${active?' ×'+active:''}</button>` : ''}
      <div class="pick-linked" hidden></div></div>`).join('') || '<p class="muted">没有匹配的邮箱</p>';
    box.scrollTop = 0;
    find('[data-pick=prev]').disabled=page===0;
    find('[data-pick=next]').disabled=page+1>=pages;
    find('.picker-foot span').textContent=(page+1)+' / '+pages;
    updateCount();
  }
  function limitWarning() {note.textContent='每次最多选择 '+limit+' 个，请缩小范围后再选。';}
  host.oninput = event => {
    if(event.target===search) filter();
  };
  search.onkeydown = e=>{if(e.key==='Enter') e.preventDefault();};
  host.onchange = event => {
    const target = event.target;
    note.textContent='';
    if(target.matches('[data-item]')) {
      if (target.checked && ids.size>=limit) {target.checked=false;return limitWarning();}
      if (target.checked) ids.add(target.value); else ids.delete(target.value);
      onChange?.();
      if (!only.checked) return updateCount();
    } else if (!target.matches('select,[data-only]')) return;
    filter();
  };
  host.onclick = event => {
    const button = event.target.closest('button');
    if(!button) return;
    if(button.hasAttribute('data-linked')) {
      const row = matches[page*pageSize+Number(button.dataset.linked)];
      const area = button.nextElementSibling;
      area.hidden=!area.hidden;
      area.innerHTML = area.hidden ? '' : row.keys.map(key=>`<div><strong>${escapeHtml(key.name)}</strong> · ${authNames[apiKeyState(key)]} · ${expiryLabel(key.expires_at)}<br>${key.permissions.map(p=>permissionNames[p]).join('、')}${!row.item.parent && key.scope_type==='aliases'?'（部分子邮箱）':''}</div>`).join('');
      return;
    }
    const action=button.dataset.pick;
    note.textContent='';
    if(action==='prev'||action==='next') {page+=action==='next'?1:-1;return draw();}
    if(action==='paste'){const area=find('.paste-area');area.hidden=!area.hidden;if(!area.hidden)find('textarea').focus();return;}
    const next=new Set(ids);
    if(action==='apply') {
      const addresses=new Set(find('textarea').value.toLowerCase().split(/[\s,，;；]+/).filter(Boolean));
      const before=addresses.size;
      for(const row of rows) if(addresses.delete(row.item.name.toLowerCase())) next.add(row.id);
      note.textContent='匹配 '+(before-addresses.size)+' 个，未匹配 '+addresses.size+' 个'+(addresses.size?'（'+[...addresses].slice(0,5).join('、')+(addresses.size>5?'…':'')+'）':'');
      if(next.size<=limit && !addresses.size) {find('textarea').value='';find('.paste-area').hidden=true;}
    } else if(action==='clear') {next.clear();only.checked=false;}
    else for(const row of matches) {
      if(action==='reverse' && next.has(row.id)) next.delete(row.id);
      else if(action!=='unused'||row.status==='none') next.add(row.id);
    }
    if(next.size>limit) return limitWarning();
    ids.clear();
    next.forEach(id=>ids.add(id));
    onChange?.();
    filter();
  };
  draw();
  return ids;
}
