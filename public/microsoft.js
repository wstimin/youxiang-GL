'use strict';

(async () => {
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null,'',location.pathname);
  const status = document.querySelector('p');
  try {
    const state = await fetch('/api/admin/state',{cache:'no-store'});
    if (!state.ok) throw new Error('会话已过期，请返回后台登录后重试。');
    const {csrfToken,loginPath} = await state.json();
    const back = document.querySelector('#return-admin');
    back.href = loginPath;
    back.classList.remove('hidden');
    const response = await fetch('/api/admin/microsoft/finish',{
      method:'POST', headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken},
      body:JSON.stringify({code:params.get('code'),state:params.get('state')})
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    status.textContent = '授权成功。已停用的母邮箱仍需手动启用。';
  } catch (error) { status.textContent = error.message; }
})();
