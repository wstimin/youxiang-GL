'use strict';

const assert = require('node:assert/strict');
const { encrypt } = require('../src/lib');

module.exports = async ({ t, call, query }) => {
  const admin = 'admin/integrations/query';
  const base = 'v1/query/';
  await call(admin,{enabled:true},'PATCH');
  const aliases = await query(`INSERT INTO aliases(mail_account_id,address)
    VALUES (1,'orders+test@example.test'), (1,'alerts@example.test'), (1,'other@example.test') RETURNING id`);
  const [first,second,other] = aliases.rows.map(a => a.id);
  const issue = async permissions => (await call(admin, {name:'API test',days:3,scope:[first,second],permissions},'POST',201)).token;
  const [codes,list,body,reader,all] = await Promise.all([['code'],['list'],['body'],['list','body'],['code','list','body']].map(issue));
  const insert = async (id,uid,code,sender,age,ttl,account=1) => (await query(
    `INSERT INTO mail_messages(mail_account_id,alias_id,uid,uid_validity,sender,subject,
      body_preview,body_text_encrypted,code_encrypted,code_expires_at,received_at,mail_expires_at)
     VALUES ($9,$1,$2,'api-sample',$3,$4,'sample preview',$5,$6,NOW()+$7::int*interval '1 minute',
       NOW()-$8::int*interval '1 minute',NOW()+interval '1 day') RETURNING id`,
    [id,uid,sender,'Ticket '+uid,encrypt('sample preview — hidden word '+uid),encrypt(code),ttl,age,account])).rows[0].id;
  const message = await insert(first,1,'039285','sales@example.test',3,5);
  await insert(first,2,'825312','billing@example.test',2,4);
  await insert(first,3,'986214','billing@example.test',1,-1);
  await insert(second,4,'745821','other@example.test',0,7);
  await insert(other,5,'945812','outside@example.test',0,7);
  const address = 'ORDERS%2Btest%40example.test';
  const get = (alias,path,token,status=200) => call(base+'aliases/'+alias+'/'+path,undefined,'GET',status,token);
  const batch = (type,aliases,token,status=200,opts={}) => call(base+'batch/'+type,{aliases,...opts},'POST',status,token);

  await t.test('code-only grants return the newest valid code without mailbox content',async()=>{
    const result = await get(address,'code',codes);
    assert.deepEqual(Object.keys(result).sort(),['code','expiresAt','receivedAt','status']);
    assert.equal(result.code,'825312');
    assert.equal((await get(first,'code?sender=SALES&keyword=Ticket',codes)).code,'039285');
    assert.deepEqual(await get(first,'code?keyword=none',codes),{status:'waiting',code:null});
    await get(first,'messages',codes,403);
    await get(first,'messages/'+message,codes,403);
    await get(first,'code',reader,403);
    await get(first,'code',body,403);
    await get(other,'code',all,403);
    await get('other@example.test','messages',all,403);
    await get(first,'code', 'cv_'+'x'.repeat(32),401);
    await call(admin,{name:'bad',days:2,scope:[first],permissions:['batch_code']},'POST',400);
  });

  await t.test('message list, body and scoped full-text searches enforce separate permissions',async()=>{
    const page = await get(address,'messages?sender=BILLING&limit=1',list);
    assert.deepEqual(Object.keys(page.items[0]).sort(),['id','received_at','sender','subject']);
    assert.ok(page.nextCursor);
    const more = await get(first,'messages?sender=billing&limit=1&cursor='+page.nextCursor,list);
    assert.equal(more.items[0].subject,'Ticket 2');
    assert.equal(more.nextCursor,null);
    assert.equal((await get(first,'messages?offset=1',list)).items[0].id,more.items[0].id);
    assert.equal((await get(first,'messages?keyword=preview',list)).items.length,0);
    assert.equal((await get(first,'messages?keyword=preview',reader)).items[0].bodyPreview,'sample preview');
    await get(first,'messages?status=code',reader,403);
    const filtered = await get(first,'messages?status=code&limit=1',all);
    assert.equal(filtered.items[0].code,'825312');
    assert.equal((await get(first,'messages?status=code&cursor='+filtered.nextCursor,all)).items[0].code,'039285');
    assert.equal((await batch('messages',[first],all,200,{status:'code',limitPerMailbox:1})).items[0].items.length,1);
    await get(first,'messages?keyword=hidden&fullText=true',list,403);
    await get(first,'messages?fullText=true',reader,400);
    await get(first,'messages?limit=51',list,400);
    await get(first,'messages?cursor=notvalid',list,400);
    await get(first,'messages/'+message,list,403);
    await get(first,'messages',body,403);
    await get(second,'messages/'+message,body,404);
    const result = await get(first,'messages?sender=sales&keyword=hidden&fullText=true&searchDays=1',reader);
    assert.equal(result.items.length,1);
    assert.equal(result.items[0].id,message);
    assert.equal(result.items[0].body,undefined);
    assert.equal((await get(address,'messages/'+message,body)).body,'sample preview — hidden word 1');
  });

  await t.test('batch results preserve order and never partially disclose an unauthorized request',async()=>{
    const refs = ['ALERTS@example.test',first,second];
    const result = await batch('codes',refs,codes);
    assert.deepEqual(result.items.map(v=>v.code),['745821','825312','745821']);
    assert.equal((await batch('codes',refs,codes,200,{sender:'sales'})).items[0].status,'waiting');
    await batch('codes',[first,other],codes,403);
    await batch('messages',[first,'other@example.test'],reader,403);
    await batch('codes',[first],list,403);
    await batch('messages',[first],codes,403);
    await batch('codes',Array(51).fill(first),all,400);
    await batch('codes',[],all,400);
    const pages = await batch('messages',refs,list,200,{limit:1});
    assert.deepEqual(pages.items.map(page=>page.items[0].subject),['Ticket 4','Ticket 3','Ticket 4']);
    assert.ok(pages.items[1].nextCursor);
    assert.equal(pages.items[1].items[0].bodyPreview,undefined);
    const logs = (await call(admin)).logs;
    assert.ok(logs.some(item=>item.action==='batch_code' && item.detail==='ok'));
    assert.ok(logs.some(item=>item.action==='batch_list' && item.detail==='403'));
    for(const value of [codes,'825312','sales@example.test','hidden word']) assert.ok(!JSON.stringify(logs).includes(value));
  });

  const addresses = (token,params='',status=200) => call(base+'aliases'+params,undefined,'GET',status,token);
  const scoped = async (scopeType,scope,permissions=['address']) =>
    (await call(admin,{name:'Scope test',days:3,scopeType,scope,permissions},'POST',201)).token;

  await t.test('address access is independent and legacy keys keep fixed alias scopes',async()=>{
    const token = await scoped(undefined,[first,second]);
    const page = await addresses(token,'?limit=1');
    assert.deepEqual(page.items,[{id:first,address:'orders+test@example.test'}]);
    assert.equal(page.nextOffset,1);
    assert.deepEqual(await addresses(token,'?limit=1&offset=1'),{items:[{id:second,address:'alerts@example.test'}],nextOffset:null});
    await addresses(token,'?limit=0',400);
    await addresses(token,'?offset=-1',400);
    await addresses(all,'',403);
    await get(first,'code',token,403);
    await get(first,'messages',token,403);
    await get(first,'messages/'+message,token,403);
    const settings = await call(admin);
    assert.ok(settings.permissions.includes('address'));
    assert.ok(settings.accounts.some(a=>Number(a.id)===1));
    assert.equal(settings.keys[0].scope_type,'aliases');
    assert.ok(settings.logs.some(log=>log.action==='address' && log.detail==='ok'));
    const invalid = {name:'invalid',days:3,permissions:['address']};
    for (const [scopeType,scope] of [['all',[first]],['accounts',[]],['aliases',[]],['accounts',[999999]],['other',[1]],['all','1']]) {
      await call(admin,{...invalid,scopeType,scope},'POST',400);
    }
    await call('admin/integrations/manage',{...invalid,permissions:['list'],scopeType:'all',scope:[]},'POST',400);
    await call('admin/integrations/manage',{...invalid,scope:[1]},'POST',400);
  });

  await t.test('only explicit query grants can read current mailbox keys without exporting or distributing',async()=>{
    const create = address => call('admin/aliases',{address,mailAccountId:1},'POST',201);
    const a = await create('delivery+one@example.test');
    const b = await create('delivery-two@example.test');
    const scope = [a.alias.id,b.alias.id,first];
    const encoded = encodeURIComponent(a.alias.address.toUpperCase());
    const config = {name:'Key delivery',days:3,scope,permissions:['aliasKey']};
    const manager = 'admin/integrations/manage';
    assert.ok(!(await call(manager)).permissions.includes('aliasKey'));
    await call(manager,{...config,scope:[1]},'POST',400);
    const legacy = await scoped('aliases',scope,['address','code','list','body']);
    await get(encoded,'key',legacy,403);
    await batch('keys',scope,legacy,403);
    const key = (await call(admin,config,'POST',201)).token;
    const {id} = (await call(admin)).keys.find(k=>k.name===config.name);
    await addresses(key,'',403);
    await get(encoded,'code',key,403);
    await get(encoded,'messages',key,403);
    await get(encoded,'messages/1',key,403);
    await get(encoded,'key',a.token,401);
    await get(other,'key',key,403);
    await batch('keys',[],key,400);
    await batch('keys',['bad address'],key,400);
    await batch('keys',Array(51).fill(a.alias.id),key,400);
    const denied = await batch('keys',[a.alias.id,other],key,403);
    assert.ok(!denied.items && !JSON.stringify(denied).includes(a.token));
    const meta = async () => (await query('SELECT exported_at,distributed_at,distribution_note FROM aliases WHERE id=ANY($1::bigint[]) ORDER BY id',[scope])).rows;
    await query("UPDATE aliases SET distributed_at=now(),distribution_note='fixture',exported_at=now() WHERE id=$1",[a.alias.id]);
    const before = await meta();
    const single = await get(encoded,'key',key);
    assert.deepEqual(single,{alias:a.alias.address,status:'ready',queryKey:a.token});
    const mixed = await batch('keys',[b.alias.id,a.alias.address.toUpperCase(),first,b.alias.id],key);
    assert.deepEqual(mixed.items,[
      {alias:String(b.alias.id),status:'ready',queryKey:b.token},single,
      {alias:String(first),status:'unavailable',queryKey:null},
      {alias:String(b.alias.id),status:'ready',queryKey:b.token}
    ]);
    assert.equal((await batch('keys',Array(50).fill(a.alias.id),key)).items.length,50);
    await get(first,'key',key,409);
    assert.deepEqual(await meta(),before);
    const logs = (await call(admin)).logs;
    assert.ok(logs.some(l=>l.action==='aliasKey' && l.detail==='ok'));
    assert.ok(logs.some(l=>l.action==='batch_aliasKey' && l.detail==='403'));
    for (const value of [key,a.token,b.token,a.alias.address]) assert.ok(!JSON.stringify(logs).includes(value));
    await query('UPDATE aliases SET token_encrypted=$1 WHERE id=$2',[encrypt(b.token),a.alias.id]);
    await get(encoded,'key',key,409);
    await query("UPDATE aliases SET token_encrypted='damaged' WHERE id=$1",[a.alias.id]);
    await get(encoded,'key',key,409);
    const renewed = await call('admin/aliases/'+a.alias.id+'/regenerate',{});
    assert.notEqual(renewed.token,a.token);
    assert.equal((await get(encoded,'key',key)).queryKey,renewed.token);
    const path = admin+'/'+id;
    await call(path,{...config,permissions:['address']},'PATCH');
    await get(encoded,'key',key,403);
    await call(path,{...config,permissions:['aliasKey','address','code','list']},'PATCH');
    assert.equal((await get(encoded,'key',key)).queryKey,renewed.token);
    for (const data of [await addresses(key),await get(encoded,'code',key),await get(encoded,'messages',key)]) {
      assert.ok(!JSON.stringify(data).includes(renewed.token));
    }
    await call(path,{action:'pause'},'PATCH');
    await get(encoded,'key',key,401);
    await call(path,{action:'resume'},'PATCH');
    await call(admin,{enabled:false},'PATCH');
    await batch('keys',[a.alias.id],key,401);
    await call(admin,{enabled:true},'PATCH');
    await call(path,undefined,'DELETE');
    await get(encoded,'key',key,401);
  });

  await t.test('account and global scopes follow new bindings without exposing another account or old mail',async()=>{
    const permissions = ['address','list','body','code','aliasKey'];
    const global = await scoped('all',[],permissions);
    const account = (await query("INSERT INTO mail_accounts(email,app_password_encrypted) VALUES ('scope@example.test','fixture') RETURNING id")).rows[0].id;
    const parent = await scoped('accounts',[account],permissions);
    assert.deepEqual((await addresses(parent)).items,[]);
    const manageAdmin = 'admin/integrations/manage';
    await call(manageAdmin,{enabled:true},'PATCH');
    const {token:manager} = await call(manageAdmin,{name:'Add',days:3,permissions:['create'],scope:[account]},'POST',201);
    const address = 'future@example.test';
    const [id] = (await call('v1/manage/accounts/'+account+'/aliases',{address},'POST',200,manager)).created;
    const fixed = await scoped('aliases',[id],permissions);
    const originalKey = (await get(address,'key',fixed)).queryKey;
    assert.ok(originalKey.startsWith('cv_'));
    await get(id,'key',manager,401);
    await batch('keys',[first,id],parent,403);
    const newMessage = await insert(id,6,'017562','agent@example.test',0,8,account);
    for (const key of [parent,global,fixed]) {
      assert.ok((await addresses(key)).items.some(item=>item.address===address));
      assert.equal((await get(address,'code',key)).code,'017562');
      assert.equal((await get(address,'key',key)).queryKey,originalKey);
      assert.equal((await get(id,'messages?keyword=hidden&fullText=true',key)).items[0].id,newMessage);
      assert.ok((await get(id,'messages/'+newMessage,key)).body.includes('hidden'));
    }
    await get(first,'messages',parent,403);
    await batch('codes',[id,first],parent,403);
    await addresses(manager,'',401);
    await call('admin/aliases/'+id,{mailAccountId:1,address,confirmRebind:true},'PATCH');
    assert.deepEqual((await addresses(parent)).items,[]);
    assert.deepEqual((await addresses(fixed)).items,[]);
    await get(address,'code',parent,403);
    await get(id,'key',parent,403);
    await get(id,'key',fixed,404);
    assert.equal((await batch('keys',[id],fixed)).items[0].queryKey,null);
    const rebound = (await get(address,'key',global)).queryKey;
    assert.ok(rebound.startsWith('cv_') && rebound!==originalKey);
    await get(id,'messages/'+newMessage,parent,403);
    await get(id,'messages?keyword=hidden&fullText=true',parent,403);
    await get(id,'code',fixed,404);
    await get(id,'messages/'+newMessage,global,404);
    await insert(id,7,'819034','agent@example.test',0,8);
    assert.equal((await get(id,'code',global)).code,'819034');
    assert.equal((await get(id,'messages',fixed)).items.length,0);
    await query('UPDATE aliases SET enabled=false WHERE id=$1',[id]);
    assert.ok(!(await addresses(global)).items.some(item=>item.address===address));
    await get(id,'key',global,404);
    assert.deepEqual((await batch('keys',[address],global)).items,[{alias:address,status:'invalid',queryKey:null}]);
    await query("UPDATE aliases SET enabled=true,token_expires_at=now()-interval '1 minute' WHERE id=$1",[id]);
    assert.ok(!(await addresses(global)).items.some(item=>item.address===address));
    await get(id,'key',global,404);
    assert.deepEqual((await batch('keys',[address],global)).items,[{alias:address,status:'invalid',queryKey:null}]);
  });

  await t.test('expired messages and disabled query modules also block valid code grants',async()=>{
    await query("UPDATE mail_messages SET mail_expires_at=now()-interval '1 second' WHERE alias_id=$1",[second]);
    assert.deepEqual(await get(second,'code',codes),{status:'waiting',code:null});
    assert.equal((await batch('messages',[second],reader)).items[0].status,'empty');
    await call(admin,{enabled:false},'PATCH');
    await get(first,'code',codes,401);
    await batch('codes',[first],codes,401);
    await call(admin,{enabled:true},'PATCH');
    assert.equal((await get(first,'code',codes)).code,'825312');
  });

  await t.test('disabled, expired and rebound mailboxes cannot be read using previous API keys',async()=>{
    for(const update of ['enabled=FALSE',"enabled=TRUE,token_expires_at=NOW()-interval '1 minute'","token_expires_at=NULL,bound_since=NOW()"]){
      await query('UPDATE aliases SET '+update+' WHERE id=$1',[first]);
      await get(first,'code',all,404);
      await get(first,'messages/'+message,all,404);
      assert.equal((await get(first,'messages?fullText=true&keyword=hidden',all)).items.length,0);
      assert.equal((await batch('codes',[first],all)).items[0].status,'invalid');
      assert.equal((await batch('messages',[first],all)).items[0].items.length,0);
    }
  });
};
