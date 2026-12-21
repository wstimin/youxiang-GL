'use strict';

const form = document.querySelector('form');
const fields = form.elements;
const steps = [...form.querySelectorAll('section')];
const next = form.querySelector('[type=submit]');
const alertBox = form.querySelector('[role=alert]');
let step = 0;
let timer;
fields.domain.value = location.host.toLowerCase();

function move(index) {
  step = index;
  alertBox.textContent = '';
  steps.forEach((section, i) => {
    section.hidden = i !== index;
    for (const input of section.querySelectorAll('input')) input.disabled = section.hidden;
  });
  document.querySelectorAll('li').forEach((li,i) => {
    if (i === index) li.setAttribute('aria-current','step');
    else li.removeAttribute('aria-current');
  });
  fields.previous.hidden = index === 0;
  next.textContent = index === 2 ? '完成安装' : '下一步';
  if (!index) check();
  else clearTimeout(timer);
}

async function check() {
  clearTimeout(timer);
  fields.retry.disabled = true;
  next.disabled = true;
  try {
    const response = await fetch('/api/setup/status', { cache:'no-store' });
    if (response.status === 404) return location.replace('/admin/login');
    if (!response.ok) throw new Error('无法获取服务状态，请检查反向代理设置。');
    const status = await response.json();
    if (step !== 0) return;
    document.querySelector('#platform').textContent = status.panel + ' 安装';
    document.querySelectorAll('dd').forEach((dd,i) => {
      const ready = status[['database','worker','maintenance'][i]];
      dd.classList.toggle('ready',ready);
      dd.textContent = ready ? '已连接' : '等待连接';
    });
    next.disabled = !status.database || !status.worker;
    alertBox.textContent = status.maintenance ? '' : '更新服务尚未连接。可继续安装，连接后才可在后台升级。';
    if (next.disabled || !status.maintenance) timer = setTimeout(check, 4000);
  } catch (error) { alertBox.textContent = error.message; }
  finally { fields.retry.disabled = false; }
}

fields.retry.onclick = check;
fields.previous.onclick = () => move(step - 1);
form.onsubmit = async event => {
  event.preventDefault();
  if (step < 2) return move(step + 1);
  if (fields.password.value !== fields.confirm.value) {
    alertBox.textContent = '两次输入的密码不一致';
    return;
  }
  next.disabled = fields.previous.disabled = true;
  alertBox.textContent = '';
  try {
    const response = await fetch('/api/setup/finish', {
      method:'POST', headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ domain:fields.domain.value, retention:Number(fields.retention.value),
        code:fields.code.value.trim(), email:fields.email.value.trim(), password:fields.password.value })
    });
    if (response.status === 404 || response.status === 409) return location.replace('/admin/login');
    if (!response.ok) throw new Error((await response.json()).error || '安装未完成');
    form.reset();
    form.hidden = document.querySelector('ol').hidden = true;
    document.querySelector('#done').hidden = false;
  } catch (error) { alertBox.textContent = error.message; }
  finally { next.disabled = fields.previous.disabled = false; }
};
move(0);
