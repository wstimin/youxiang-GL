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
    assert.equal((await addresses(key)).items.find(item=>item.address===a.alias.address).queryKey,renewed.token);
    assert.equal((await get(encoded,'code',key)).queryKey,renewed.token);
    assert.equal((await get(encoded,'messages',key)).queryKey,renewed.token);
    const stripped = {...config,permissions:['address','code','list']};
    await call(path,stripped,'PATCH');
    assert.ok(!('queryKey' in (await get(encoded,'code',key))));
    await call(path,{...config,permissions:['aliasKey','address','code','list']},'PATCH');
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
      assert.equal((await addresses(key)).items.find(item=>item.address===address).queryKey,originalKey);
      assert.equal((await get(id,'code',key)).queryKey,originalKey);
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
    assert.equal((await get(address,'messages',global)).queryKey,rebound);
    assert.equal((await get(address,'messages',fixed)).queryKey,null);
    assert.equal((await batch('codes',[id],fixed)).items[0].queryKey,null);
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
    assert.equal((await batch('messages',[id],global)).items[0].queryKey,null);
    assert.deepEqual((await batch('keys',[address],global)).items,[{alias:address,status:'invalid',queryKey:null}]);
    await query("UPDATE aliases SET enabled=true,token_expires_at=now()-interval '1 minute' WHERE id=$1",[id]);
    assert.ok(!(await addresses(global)).items.some(item=>item.address===address));
    await get(id,'key',global,404);
    assert.equal((await batch('messages',[id],global)).items[0].queryKey,null);
    assert.deepEqual((await batch('keys',[address],global)).items,[{alias:address,status:'invalid',queryKey:null}]);
  });

  await t.test('address pagination attaches keys past the first 50 only with both grants',async()=>{
    const {createAlias} = require('../src/mailboxes');
    const account = (await query("INSERT INTO mail_accounts(email,app_password_encrypted) VALUES ('pages@example.test','fixture') RETURNING id")).rows[0].id;
    const addressOnly = await scoped('accounts',[account]);
    const both = await scoped('accounts',[account],['address','aliasKey']);
    const expected = new Map();
    for (let i=0;i<123;i++) {
      const row = await createAlias({query},account,'page-'+i+'@example.test','');
      expected.set(row.alias.address,row.token);
    }
    const lengths = [];
    let offset = 0;
    do {
      const page = await addresses(both,'?offset='+offset);
      lengths.push(page.items.length);
      for (const row of page.items) {
        assert.ok(expected.has(row.address) && row.queryKey===expected.get(row.address));
        assert.deepEqual(Object.keys(row).sort(),['address','id','queryKey']);
        expected.delete(row.address);
      }
      offset = page.nextOffset;
    } while (offset !== null);
    assert.equal(expected.size,0);
    assert.deepEqual(lengths,[50,50,23]);
    const last = await addresses(addressOnly,'?offset=100');
    assert.equal(last.items.length,23);
    assert.ok(last.items.every(item=>!('queryKey' in item)));
    await get(last.items[0].id,'code',both,403);
    await get(last.items[0].id,'messages',both,403);
  });

  await t.test('mailbox-level key follows enabled endpoints and preserves the legacy response otherwise',async()=>{
    const create = address => call('admin/aliases',{address,mailAccountId:1},'POST',201);
    const a = await create('attach+one@example.test');
    const b = await create('attach-two@example.test');
    const scope = [a.alias.id,b.alias.id,first];
    const mid = await insert(a.alias.id,201,'019378','sample@example.test',1,9);
    const plain = await scoped('aliases',scope,['code','list','body','address']);
    const extra = await scoped('aliases',scope,['code','list','body','address','aliasKey']);
    const ref = encodeURIComponent(a.alias.address);
    const refs = [b.alias.id,a.alias.address,first,b.alias.id];
    const responses = async token => [
      await get(ref,'code',token),
      await get(ref,'messages',token),
      await get(ref,'messages?status=code',token),
      await get(ref,'messages?keyword=hidden&fullText=true',token),
      await get(ref,'messages/'+mid,token),
      await batch('codes',refs,token),
      await batch('messages',refs,token)
    ];
    const old = await responses(plain);
    const enriched = await responses(extra);
    assert.ok(!JSON.stringify(old).includes('queryKey'));
    assert.equal(enriched[0].code,'019378');
    assert.equal(enriched[3].items[0].id,mid);
    for (const item of enriched.slice(0,5)) {
      assert.equal(item.queryKey,a.token);
      delete item.queryKey;
    }
    for (const response of enriched.slice(5)) {
      assert.deepEqual(response.items.map(r=>r.queryKey),[b.token,a.token,null,b.token]);
      response.items.forEach(item=>{delete item.queryKey;});
    }
    assert.deepEqual(enriched,old);
    assert.equal((await get(b.alias.id,'code',extra)).queryKey,b.token);
    assert.equal((await get(b.alias.id,'messages',extra)).queryKey,b.token);
    for (const op of ['codes','messages']) {
      const error = await batch(op,[a.alias.id,other],extra,403);
      assert.ok(!error.items && !error.queryKey);
    }
    const justCodes = await scoped('aliases',scope,['code','aliasKey']);
    assert.equal((await get(ref,'code',justCodes)).queryKey,a.token);
    await addresses(justCodes,'',403);
    await get(ref,'messages',justCodes,403);
    const logs = (await call(admin)).logs;
    for (const op of ['code','list','body','batch_code','batch_list']) {
      assert.ok(logs.some(row=>row.action===op+'+aliasKey' && row.detail==='ok'));
    }
    for (const value of [a.token,b.token,extra]) assert.ok(!JSON.stringify(logs).includes(value));
    await query("UPDATE aliases SET token_encrypted='damaged' WHERE id=$1",[a.alias.id]);
    const damaged = await get(ref,'code',extra);
    assert.equal(damaged.code,'019378');
    assert.equal(damaged.queryKey,null);
  });

  await t.test('in-flight queries never attach a replacement key or one from a revoked grant',async()=>{
    const {pool,digest} = require('../src/lib');
    const {alias} = await call('admin/aliases',{address:'changing@example.test',mailAccountId:1},'POST',201);
    const grant = await scoped('aliases',[alias.id],['code','aliasKey']);
    // Change the live database immediately after resolving the mailbox.
    const duringRead = async change => {
      const original = pool.query;
      let changed = false;
      pool.query = async (sql,args) => {
        const result = await original(sql,args);
        if (!changed && sql.includes('AS active FROM aliases a')) {
          changed = true;
          await change();
        }
        return result;
      };
      try {
        const response = await get(alias.id,'code',grant);
        assert.ok(changed);
        assert.equal(response.queryKey,null);
      } finally {
        pool.query = original;
      }
    };
    await duringRead(()=>call('admin/aliases/'+alias.id+'/regenerate',{}));
    assert.ok((await get(alias.id,'code',grant)).queryKey.startsWith('cv_'));
    await duringRead(()=>query("UPDATE api_keys SET permissions=ARRAY['code'],revision=revision+1 WHERE token_digest=$1",[digest(grant)]));
    assert.ok(!('queryKey' in await get(alias.id,'code',grant)));
  });

  await t.test('upgrade creates empty exclusions on existing API keys and preserves their grants',async()=>{
    const {initDatabase} = require('../src/lib');
    const current = await scoped('aliases',[first,second]);
    const before = await addresses(current);
    await query('ALTER TABLE api_keys DROP COLUMN exclusions');
    await initDatabase();
    assert.deepEqual(await addresses(current),before);
    assert.ok((await call(admin)).keys.every(k=>!Object.keys(k.exclusions).length && k.excluded_count===0));
  });

  await t.test('per-key exclusions filter before pagination, cover all queries and follow mailbox changes',async()=>{
    const {createAlias} = require('../src/mailboxes');
    const account = async name => (await query("INSERT INTO mail_accounts(email,app_password_encrypted) VALUES ($1,'fixture') RETURNING id",[name+'@example.test'])).rows[0].id;
    const owner = await account('included');
    const blocked = await account('excluded');
    const make = (n,label,account=owner) => createAlias({query},account,'rule-'+n+'@example.test',label);
    const a=await make(1,'VIP');
    const b=await make(2,'VIP future');
    const c=await make(3,'苹果自用01');
    const d=await make(4,'other');
    const e=await make(5,'other');
    const f=await make(6,'other',blocked);
    const g=await make(7,'Other');
    const h=await make(8,'_100%');
    const i=await make(9,'A1001');
    const mark=(row,sent)=>call('admin/aliases/distribution',{items:[{id:Number(row.alias.id),version:1}],distributed:sent});
    await mark(e,true);
    await mark(c,true);
    const mid = await insert(a.alias.id,801,'386123','source@example.test',1,10,owner);
    const config={name:'excluded-test',scopeType:'accounts',scope:[owner,blocked],days:3,
      permissions:['address','code','body','list','aliasKey']};
    const rules={aliases:[d.alias.id],accounts:[blocked],exact:[' vip '],contains:['自用','_100%'],distribution:'distributed'};
    const issueRules=async (config,exclusions)=> (await call(admin,{...config,exclusions},'POST',201)).token;
    const key=await issueRules(config,rules);
    const another=await issueRules({...config,name:'unrestricted'},{});
    const lookup=async()=> (await call(admin)).keys.find(k=>k.name===config.name);
    const record=await lookup();
    const path=admin+'/'+record.id;
    const listIds=async key=>(await addresses(key)).items.map(x=>String(x.id));
    assert.equal(record.excluded_count,6);
    assert.deepEqual(record.exclusions.exact,['vip']);
    assert.deepEqual(await listIds(key),[b,g,i].map(x=>String(x.alias.id)));
    assert.equal((await addresses(key,'?offset=1&limit=1')).items[0].address,g.alias.address);
    assert.equal((await addresses(key,'?offset=2&limit=1')).nextOffset,null);
    assert.equal((await get(a.alias.id,'code',another)).code,'386123');
    assert.equal((await get(a.alias.id,'key',another)).queryKey,a.token);
    for (const ref of [a.alias.id,a.alias.address]) {
      for (const op of ['code','key','messages','messages?keyword=hidden&fullText=true','messages/'+mid]) {
        const denied=await get(ref,op,key,403);
        assert.deepEqual(Object.keys(denied),['error']);
      }
    }
    for (const op of ['codes','keys','messages']) {
      assert.deepEqual(Object.keys(await batch(op,[b.alias.id,c.alias.address],key,403)),['error']);
    }
    for (const row of [d,e,f,h]) await get(row.alias.id,'key',key,403);
    const future=await make(10,'future自用');
    const parentFuture=await make(11,'other',blocked);
    await get(future.alias.id,'messages',key,403);
    await get(parentFuture.alias.id,'code',key,403);
    await query("UPDATE aliases SET label='open' WHERE id=$1",[a.alias.id]);
    assert.equal((await get(a.alias.id,'messages/'+mid,key)).queryKey,a.token);
    await mark(e,false);
    assert.equal((await get(e.alias.id,'key',key)).queryKey,e.token);
    await get(c.alias.id,'code',key,403);
    await mark(b,true);
    await get(b.alias.id,'key',key,403);
    await call(path,{...config,revision:record.revision},'PATCH');
    assert.deepEqual((await lookup()).exclusions,record.exclusions);
    await call(path,{...config,exclusions:{},revision:record.revision},'PATCH',409);
    await call(path,{...config,exclusions:{distribution:'undistributed'}},'PATCH');
    assert.deepEqual(await listIds(key),[b,c].map(x=>String(x.alias.id)));
    await call(path,{...config,exclusions:{}},'PATCH');
    assert.deepEqual(await listIds(key),await listIds(another));
    const fixed=await issueRules({...config,name:'fixed',scopeType:'aliases',scope:[c.alias.id,d.alias.id]},rules);
    assert.deepEqual(await listIds(fixed),[]);
    const global=await issueRules({...config,name:'global',scopeType:'all',scope:[]},rules);
    await get(d.alias.id,'code',global,403);
    await get(future.alias.address,'messages',global,403);
    await get(parentFuture.alias.id,'key',global,403);
    await get(g.alias.id,'key',global);
    const noKeys=await issueRules({...config,permissions:['list'],name:'no-key'},rules);
    await get(c.alias.id,'messages',noKeys,403);
    await get(g.alias.id,'messages',noKeys);
    const {pool} = require('../src/lib');
    const original = pool.query;
    try {
      pool.query = async (sql,params)=>{
        const result = await original(sql,params);
        if (sql.includes('AS active FROM aliases a')) {
          await original("UPDATE aliases SET label='自用' WHERE id=$1",[g.alias.id]);
        }
        return result;
      };
      await get(g.alias.id,'messages',noKeys,403);
    } finally {
      pool.query = original;
    }
    for (const invalid of [null,[],{typo:1},{contains:[' ']},{exact:['x'.repeat(81)]},
      {distribution:'all'},{accounts:[9999999]},{aliases:[-2]},{aliases:[{}]}]) {
      await call(admin,{...config,exclusions:invalid},'POST',400);
    }
    await call('admin/integrations/manage',{...config,permissions:['list'],exclusions:rules},'POST',400);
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
