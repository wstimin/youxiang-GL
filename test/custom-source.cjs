'use strict';

const assert=require('node:assert/strict');
const http=require('../src/source-http');
const {pullCustom,parseConfig}=require('../src/custom-source');
const {syncSources}=require('../src/sources');
const {processMessage}=require('../src/worker');
const {decrypt}=require('../src/lib');

module.exports=async ({t,query,call,one})=>{
  const admin='admin/integrations/provider',base=admin+'/custom';
  const endpoint='https://mail.example.test/v1/messages';
  const config={method:'GET',auth:'bearer',params:{address:'{email}',size:'{limit}'},
    fields:{items:'data.rows',id:'id',to:'delivery.0.email',from:'sender.email',date:'ts',subject:'title',body:'html',code:'pin'}};
  const email='remote@example.test',secret='private-demo-key';
  const request={name:'Custom',email,minutes:10,endpoint,secret,config};
  const address='target@example.test';
  const original={id:'uid-a',delivery:[{email:address}],ts:Date.now(),sender:{email:'from@example.test'},
    title:'Mapped message',html:'<b>Sample body</b>',pin:'013452'};
  const response=rows=>({data:{rows}});
  const run=()=>syncSources(processMessage,102400);
  await t.test('custom endpoints require public HTTPS and validate all DNS results before connecting',async t=>{
    for(const addr of ['127.0.0.1','169.254.169.254','10.1.2.3','192.168.0.1','::ffff:10.0.0.1','::1','fc00::1','fe80::1']) {
      assert.equal(http.publicAddress(addr),false);
    }
    assert.ok(http.publicAddress('1.1.1.1'));
    for(const input of ['http://example.test',endpoint+'?token=123','https://localhost','https://127.0.0.1/','https://a:b@example.test','https://[::1]/']) {
      assert.throws(()=>http.endpointFor(input));
    }
    t.mock.method(require('node:dns').promises,'lookup',async()=>[{address:'1.1.1.1',family:4},{address:'::1',family:6}]);
    await assert.rejects(http.requestJson(new URL(endpoint),'GET',{}),/公网/);
    for(const input of [{auth:'header',authName:'Host'},{params:{q:{}}},{fields:{...config.fields,id:'constructor.a'}}]) {
      assert.throws(()=>parseConfig({...config,...input}));
    }
  });

  await t.test('HTTPS transport pins the checked address and does not follow redirects',async t=>{
  const {Readable}=require('node:stream');
  const {EventEmitter}=require('node:events');
  t.mock.method(require('node:dns').promises,'lookup',async()=>[{address:'1.1.1.1',family:4}]);
  let statusCode=200;
  const outbound=t.mock.method(require('node:https'),'request',(url,options,reply)=>{
    assert.equal(url.hostname,'mail.example.test');
    assert.equal(options.agent,false);
    options.lookup(url.hostname,{},(error,ip,family)=>{
      assert.ifError(error);
      assert.equal(ip,'1.1.1.1');
      assert.equal(family,4);
    });
    const req=new EventEmitter();
    req.end=()=>reply(Object.assign(Readable.from([Buffer.from('{"items":[]}')]),{statusCode}));
    return req;
  });
  assert.deepEqual(await http.requestJson(new URL(endpoint),'GET',{}),{items:[]});
  statusCode=302;
  await assert.rejects(http.requestJson(new URL(endpoint),'GET',{}),/HTTP 302/);
  assert.equal(outbound.mock.callCount(),2);
});

  await t.test('custom requests support JSON POST, header, Basic, query and unauthenticated requests',async t=>{
    let sent;
    t.mock.method(http,'requestJson',async(url,method,headers,body)=>{
      sent={url,method,headers,body:JSON.parse(body)};
      return response([3,2,1].map(id=>({...original,id})));
    });
    for(const auth of ['header','query','json','basic','none']) {
      const settings=parseConfig({...config,method:'POST',auth,authName:'X-Key',params:{start:'{after}',count:'{limit}',account:'{email}'}});
      const page=await pullCustom(endpoint,settings,'user:key',email,1,10);
      assert.deepEqual(page.items.map(i=>i.uid),[2,3]);
      assert.deepEqual(sent.body,{start:1,count:10,account:email,...(auth==='json'?{'X-Key':'user:key'}:{})});
      assert.equal(sent.method,'POST');
      assert.equal(sent.headers['X-Key'],auth==='header'?'user:key':undefined);
      assert.equal(sent.headers.Authorization,auth==='basic'?'Basic dXNlcjprZXk=':undefined);
      assert.equal(sent.url.searchParams.get('X-Key'),auth==='query'?'user:key':null);
    }
  });

  await t.test('custom API lifecycle tests without writes, isolates credentials, routes and deduplicates mail, handles edits and disconnects',async t=>{
    await query("UPDATE api_sources SET next_sync=now()+interval '1 day'");
    await call(admin,{enabled:false},'PATCH');
    let rows=[original],calls=0,fail=false;
    t.mock.method(http,'requestJson',async(url,method,headers)=>{
      calls++;
      assert.equal(url.searchParams.get('address'),email);
      assert.equal(headers.Authorization,'Bearer '+secret);
      if(fail) throw new Error('private upstream failure '+secret);
      return response(rows);
    });
    const total=async()=>Number((await one('SELECT count(*) AS n FROM mail_messages')).n);
    const initial=await total();
    assert.equal((await call(base+'/test',request)).count,1);
    assert.equal(await one("SELECT id FROM mail_accounts WHERE email='remote@example.test'"),undefined);
    assert.equal(await total(),initial);
    rows=[{...original,ts:'invalid'}];
    await call(base,request,'POST',400);
    rows=[original];
    const {id,account}=await call(base,request,'POST',201);
    const stored=()=>one('SELECT * FROM api_sources WHERE id='+id);
    const source=await stored();
    assert.equal(decrypt(source.secret_encrypted),secret);
    const detail=await call(base+'/'+id);
    for(const value of [source,detail,await call(admin)]) assert.ok(!JSON.stringify(value).includes(secret));
    assert.equal((await one('SELECT provider FROM mail_accounts WHERE id='+account)).provider,'api');
    await call(base+'/'+id+'/sync',{},'POST',409);
    const {token}=await call('admin/aliases',{mailAccountId:account,address},'POST',201);
    const before=calls;
    await run();
    assert.equal(calls,before);
    await call(admin,{enabled:true},'PATCH');
    const sync=async()=>{await call(base+'/'+id+'/sync',{});await run();};
    await sync();
    assert.equal((await stored()).last_error,null);
    assert.equal((await one('SELECT sync_status FROM mail_accounts WHERE id='+account)).sync_status,'completed');
    assert.equal(await total(),initial+1);
    const mail=await one('SELECT * FROM mail_messages WHERE mail_account_id='+account);
    assert.equal(decrypt(mail.body_text_encrypted),'Sample body');
    assert.equal(decrypt(mail.code_encrypted),'013452');
    assert.equal((await call('query/batch',{tokens:[token]})).results[0].message.code,'013452');
    await sync();
    assert.equal(await total(),initial+1);
    await call(base,{...detail,endpoint:'https://other.example.test/inbox'},'POST',400);
    await call(base,{...detail,name:'Edited',minutes:4});
    await call(base,detail,'POST',409);
    rows=[{...original,id:'uid-b',delivery:[{email:'a@example.test'}],pin:'',html:'Verification code 987654'}];
    await sync();
    const unmatched=await one('SELECT * FROM mail_messages WHERE mail_account_id='+account+' ORDER BY id DESC LIMIT 1');
    assert.equal(unmatched.alias_id,null);
    assert.equal(decrypt(unmatched.code_encrypted),'987654');
    fail=true;
    await sync();
    assert.equal((await stored()).last_error,'连接或数据校验失败');
    assert.ok(!JSON.stringify((await query("SELECT * FROM audit_logs WHERE actor='api:provider' OR action LIKE 'provider_%'")).rows).includes(secret));
    await call(admin+'/'+id,undefined,'DELETE');
    assert.equal(await stored(),undefined);
    assert.equal(await total(),initial+2);
  });
};
