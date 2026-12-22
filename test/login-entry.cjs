'use strict';

const assert = require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {authenticator}=require('otplib');
const {command}=require('../src/login-entry');
const {hashPassword,encrypt,initDatabase}=require('../src/lib');

module.exports=async ({t,call,query,server})=>{
  const base='http://127.0.0.1:'+server.address().port;
  const request=(url,opts={})=>fetch(base+url,{redirect:'manual',...opts});
  const post=(url,body)=>request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const entry='admin/login-path';
  const initial='/admin/login',manual='/管理入口_8-A';
  const admin={headers:{Cookie:'cv_session=session'}};
  const login='/api/admin/login';
  async function expectEntry(path,options,signedIn) {
    const response=await request(path,options);
    assert.equal(response.status,200);
    assert.match(response.headers.get('cache-control'),/no-store/);
    assert.match(response.headers.get('vary'),/Cookie/);
    const html=await response.text();
    assert.equal(html.includes('class="admin-shell"'),signedIn);
    assert.equal(html.includes('id="login-form"'),!signedIn);
  }
  const password=randomBytes(16).toString('hex');
  const creds={email:'admin@example.test',password};
  await query('UPDATE users SET password_hash=$1,totp_secret_encrypted=NULL WHERE id=1',[await hashPassword(password)]);
  await t.test('entry requires a valid administrator session, CSRF, and a non-reserved single segment',async()=>{
    await expectEntry(initial,{},false);
    await expectEntry(initial,admin,true);
    assert.equal((await request('/admin',admin)).status,404);
    const edit={method:'PATCH',body:JSON.stringify({path:manual,previous:initial}),headers:{'Content-Type':'application/json'}};
    assert.equal((await request('/api/'+entry,edit)).status,401);
    assert.equal((await request('/api/'+entry,{...edit,headers:{...edit.headers,...admin.headers}})).status,403);
    for(const path of ['','//admin','/Admin','setup','health','a/b','..','assets','api','microsoft-callback','https://other.example','x?x','#','%2f','a'.repeat(65),null]){
      await call(entry,{path,previous:initial},'PATCH',400);
    }
    assert.equal((await call('admin/state')).loginPath,initial);
  });
  await t.test('manual entry persists through startup and hides old pages and login routes',async()=>{
    assert.equal((await call(entry,{path:manual.slice(1),previous:initial},'PATCH')).loginPath,manual);
    await initDatabase();
    assert.equal((await call('admin/state')).loginPath,manual);
    for(const path of [initial,'/ADMIN/LOGIN','/admin','/assets/admin.html','/assets/login.html','/assets/%6cogin.html','/assets/foo/../admin.html']){
      const res=await request(path);
      assert.equal(res.status,404,path);
      assert.equal(res.headers.get('location'),null);
      assert.ok(!(await res.text()).includes(manual));
    }
    for(const path of ['/','/api/version','/assets/login.js','/assets/admin.js']){
      const res=await request(path);
      assert.equal(res.status,200);
      assert.ok(!(await res.text()).includes(manual));
    }
    await expectEntry(manual,{},false);
    await expectEntry(manual,admin,true);
    await expectEntry(manual,{headers:{Cookie:'cv_session=expired'}},false);
    assert.equal((await request(initial,admin)).status,404);
    assert.equal((await request('/admin',admin)).status,404);
    assert.equal((await post(login,creds)).status,404);
    assert.equal((await post(login,{...creds,loginPath:initial})).status,404);
    assert.equal((await post(login,{...creds,loginPath:manual})).status,200);
    await call(entry,{path:'stale',previous:initial},'PATCH',409);
  });
  await t.test('entry changes invalidate open 2FA challenges, preserve sessions, and support command recovery',async()=>{
    const otp=authenticator.generateSecret();
    await query('UPDATE users SET totp_secret_encrypted=$1 WHERE id=1',[encrypt(otp)]);
    const challenge=await (await post(login,{...creds,loginPath:manual})).json();
    assert.ok(challenge.requiresTotp);
    const newer='/'+randomBytes(12).toString('hex');
    assert.equal(await command(['set',newer.slice(1)]),newer);
    assert.equal(await command(['show']),newer);
    assert.equal((await request(manual)).status,404);
    assert.equal((await request(newer)).status,200);
    const check=(loginPath,token)=>post(login+'/totp',{loginPath,challenge:token,code:authenticator.generate(otp)});
    assert.equal((await check(manual,challenge.challenge)).status,404);
    assert.equal((await check(newer,challenge.challenge)).status,401);
    const next=await (await post(login,{...creds,loginPath:newer})).json();
    const logged=await check(newer,next.challenge);
    assert.equal(logged.status,200);
    assert.match(logged.headers.get('set-cookie'),/cv_session=/);
    await expectEntry(newer,{headers:{Cookie:logged.headers.get('set-cookie').split(';')[0]}},true);
    await expectEntry(newer,admin,true);
    assert.equal((await call('admin/logout',{},'POST')).loginPath,newer);
    await expectEntry(newer,admin,false);
    assert.equal((await request('/admin',admin)).status,404);
    assert.equal(await command(['reset']),initial);
    assert.equal((await request(newer)).status,404);
    assert.equal((await request(initial)).status,200);
    const {rows}=await query("SELECT action,target,detail FROM audit_logs WHERE action LIKE 'login_path_%'");
    assert.equal(rows.length,3);
    for(const suffix of [manual,newer]) assert.ok(!JSON.stringify(rows).includes(suffix));
  });
};
