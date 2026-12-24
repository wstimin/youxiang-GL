'use strict';

// Only list metadata is kept across pages, never the plaintext query key.
const selectedAliases = new Map();
const copyOptions = document.querySelector('#alias-copy-options');
const exportMenu = document.querySelector('#aliases .export-menu');
let copyTrigger = null;

function aliasItems(rows) {
  return rows.map(row => ({id:Number(row.id), version:row.key_version}));
}

function aliasRows(id) {
  return id === 'selected' ? [...selectedAliases.values()]
    : adminPagination.aliases.rows.filter(row => String(row.id) === id);
}

function aliasStatus(row) {
  const left = row.token_expires_at ? Date.parse(row.token_expires_at) - Date.now() : Infinity;
  const title = row.token_expires_at ? '到期时间 ' + formatDate(row.token_expires_at) : '永久有效';
  const badge = left <= 0 ? '<span class="badge error">已过期</span>'
    : left <= 72 * 3600000 ? '<span class="badge soon">即将到期</span>'
    : row.enabled ? '<span class="badge">已启用</span>' : '';
  return `<div class="alias-meta" title="${title}">${badge}${row.enabled ? '' : '<span class="badge off">已停用</span>'}</div>`;
}

function aliasDistribution(row) {
  const sent = Boolean(row.distributed_at);
  return `<div class="alias-meta">
    <button class="badge delivery-status${sent ? '' : ' off'}" data-delivery="${row.id}" title="${sent ? '编辑分发记录' : '标记已分发'}">${sent ? '已分发' : '未分发'} <i data-lucide="chevron-down" class="icon"></i></button>
    ${sent ? `<small>${formatDate(row.distributed_at)}</small>` : ''}
    ${row.distribution_note ? `<small class="alias-note" title="${escapeHtml(row.distribution_note)}">${escapeHtml(row.distribution_note)}</small>` : ''}
  </div>`;
}

function updateAliasSelection() {
  const table = document.querySelector('#aliases-table');
  const controls = document.querySelector('#aliases .bulk-controls');
  const boxes = [...table.querySelectorAll('tbody input[type=checkbox]')];
  for (const box of boxes) box.checked = selectedAliases.has(box.value);
  const all = table.querySelector('th input');
  if (all) {
    all.checked = boxes.every(box => box.checked);
    all.indeterminate = !all.checked && boxes.some(box => box.checked);
  }
  controls.hidden = !selectedAliases.size;
  controls.querySelector('span').textContent = `已选 ${selectedAliases.size} 项`;
  document.querySelector('#export-selected-aliases').disabled = !selectedAliases.size;
  document.querySelector('#copy-selected-aliases').disabled = !selectedAliases.size;
  document.querySelector('[data-copy-options="selected"]').disabled = !selectedAliases.size;
}

function clearAliasSelection() {
  selectedAliases.clear();
  updateAliasSelection();
}

function bindAliasSelection(table, rows) {
  closeCopyOptions();
  for (const row of rows) {
    const id = String(row.id);
    if (!selectedAliases.has(id)) continue;
    if (selectedAliases.get(id).key_version !== row.key_version) selectedAliases.delete(id);
    else selectedAliases.set(id,row);
  }
  updateAliasSelection();
  table.onchange = event => {
    const box = event.target;
    if (!box.matches('input[type=checkbox]')) return;
    const affected = box.closest('th') ? rows : rows.filter(row => String(row.id) === box.value);
    for (const row of affected) {
      const id = String(row.id);
      if (!box.checked) selectedAliases.delete(id);
      else if (selectedAliases.has(id) || selectedAliases.size < 500) selectedAliases.set(id,row);
      else toastMessage('每次最多选择 500 个子邮箱');
    }
    updateAliasSelection();
  };
}

function editDistribution(rows, cancel = false) {
  if (!rows.length) return;
  const single = rows.length === 1;
  const row = rows[0];
  const sent = single && row.distributed_at;
  const title = cancel ? '取消分发' : sent ? '分发记录' : '标记已分发';
  const note = single ? row.distribution_note : '';
  openModal(title, `<form id="delivery-form" class="form-grid">
    <p class="muted">${single ? escapeHtml(row.address) : `已选择 ${rows.length} 个子邮箱`}${sent ? ' · 分发于 ' + formatDate(row.distributed_at) : ''}</p>
    ${cancel ? '<p>将清除所选邮箱的分发时间和备注。已发出的密钥仍可使用。</p>' :
      `<label class="field">分发备注（选填）<input name="note" maxlength="160" placeholder="${single ? '例如订单编号或收件人' : '留空保留已有备注'}" value="${escapeHtml(note)}"></label>
       <small class="muted">仅记录分发状态，不会发送邮件或改变导出状态。</small>`}
    <div class="form-actions">
      ${sent && !cancel ? '<button type="button" class="btn btn-secondary" data-undo>取消分发</button>' : ''}
      <button type="submit" class="btn btn-primary">${cancel ? '确认取消分发' : sent ? '保存备注' : '确认已分发'}</button>
    </div><span role="alert" class="danger-text"></span></form>`);
  const form = modalRoot.querySelector('#delivery-form');
  const undo = form.querySelector('[data-undo]');
  if (undo) undo.onclick = () => editDistribution(rows,true);
  form.onsubmit = async event => {
    event.preventDefault();
    const submit = form.querySelector('[type=submit]');
    const value = form.elements.note?.value.trim();
    submit.disabled = true;
    try {
      await api('/api/admin/aliases/distribution', {method:'POST',body:JSON.stringify({
        items:aliasItems(rows),distributed:!cancel,note:single || value ? value : undefined
      })});
    } catch (error) {
      form.querySelector('[role=alert]').textContent = error.message;
      submit.disabled = false;
      return;
    }
    if (form.isConnected) closeModal();
    for (const item of rows) selectedAliases.delete(String(item.id));
    updateAliasSelection();
    toastMessage(cancel ? `已取消 ${rows.length} 项分发记录` : `已保存 ${rows.length} 项分发记录`);
    loadAdminList('aliases').catch(error => toastMessage(error.message));
  };
}

function formatAliasCopy(rows, format, origin) {
  if (format === 'address') return rows.map(row => row.address).join('\n');
  if (format === 'token') return rows.map(row => row.token).join('\n');
  const pairs = formatAliasSecrets(rows);
  return format === 'url' ? origin + '/\n' + pairs : pairs;
}

async function copyAliases(button, format = 'pair') {
  const rows = aliasRows(button.dataset.copyAlias);
  if (!rows.length) return toastMessage('请先勾选子邮箱');
  if (!navigator.clipboard) return toastMessage('请通过 HTTPS 打开后台以使用剪贴板');
  button.disabled = true;
  try {
    const content = async () => {
      if (format === 'address') return formatAliasCopy(rows,format);
      const data = await api('/api/admin/aliases/copy', {method:'POST',body:JSON.stringify({items:aliasItems(rows)})});
      return formatAliasCopy(data.aliases,format,location.origin);
    };
    // Start the clipboard write inside the click event, including on Safari.
    if (window.ClipboardItem && navigator.clipboard.write) {
      const blob = content().then(text => new Blob([text],{type:'text/plain'}));
      await navigator.clipboard.write([new ClipboardItem({'text/plain':blob})]).catch(async error => {
        await blob;
        throw error;
      });
    } else await navigator.clipboard.writeText(await content());
    button.classList.add('copied');
    setTimeout(() => button.classList.remove('copied'),1500);
    toastMessage(`已复制 ${rows.length} 项`);
  } catch (error) {
    toastMessage(error instanceof DOMException ? '复制失败，请允许浏览器访问剪贴板' : error.message);
  } finally {
    button.disabled = button.dataset.copyAlias === 'selected' && !selectedAliases.size;
  }
}

function closeCopyOptions() {
  copyTrigger?.setAttribute('aria-expanded','false');
  copyTrigger = null;
  copyOptions.hidden = true;
}

function showCopyOptions(trigger) {
  copyTrigger = trigger;
  trigger.setAttribute('aria-expanded','true');
  copyOptions.hidden = false;
  positionCopyOptions();
  copyOptions.querySelector('button').focus({preventScroll:true});
}

function positionCopyOptions() {
  if (!copyTrigger) return;
  const rect = copyTrigger.getBoundingClientRect();
  if (rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) return closeCopyOptions();
  copyOptions.style.left = Math.max(8,Math.min(innerWidth-copyOptions.offsetWidth-8,rect.right-copyOptions.offsetWidth))+'px';
  copyOptions.style.top = (rect.bottom+copyOptions.offsetHeight+12 < innerHeight ? rect.bottom+5 : Math.max(8,rect.top-copyOptions.offsetHeight-5))+'px';
}

document.addEventListener('click',event => {
  const trigger = event.target.closest('[data-copy-options]');
  const previous = copyTrigger;
  if (!event.target.closest('.export-menu')) exportMenu.open = false;
  closeCopyOptions();
  if (trigger) {
    if (previous !== trigger) showCopyOptions(trigger);
    return;
  }
  const option = event.target.closest('#alias-copy-options [data-format]');
  if (option && previous?.isConnected) {
    previous.focus({preventScroll:true});
    return copyAliases(previous.previousElementSibling,option.dataset.format);
  }
  const button = event.target.closest('[data-copy-alias]');
  if (button) return copyAliases(button);
  const delivery = event.target.closest('[data-delivery]');
  if (delivery) editDistribution(aliasRows(delivery.dataset.delivery));
});
document.addEventListener('keydown',event => {
  if (event.key !== 'Escape') return;
  copyTrigger?.focus({preventScroll:true});
  closeCopyOptions();
  exportMenu.open = false;
});
window.addEventListener('resize',closeCopyOptions);
document.addEventListener('scroll',positionCopyOptions,true);
