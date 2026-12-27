'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {randomBytes} = require('node:crypto');
const {once} = require('node:events');
const {PGlite} = require('@electric-sql/pglite');

test('copy and TXT share the same pair format and keep keys outside the query URL', () => {
  const read = name => require('node:fs').readFileSync('public/'+name+'.js','utf8');
  const admin = read('admin');
  const actions = read('alias-actions');
  const format = require('node:vm').runInNewContext(
    admin.slice(admin.indexOf('function formatAliasSecrets('), admin.indexOf('function downloadText(')) +
    actions.slice(actions.indexOf('function aliasColumns('), actions.indexOf('async function copyAliases(')) +
    '\nformatAliasCopy'
  );
  const rows = [{address:'one@example.test',token:'first'},{address:'two@example.test',token:'second'}];
  const pairs = 'one@example.test--first\ntwo@example.test--second';
  assert.equal(format([{path:'/code/a'},{path:'/code/b'}],'link','https://example.test'),
    'https://example.test/code/a\nhttps://example.test/code/b');
  const linked=rows.map((r,i)=>({...r,path:'/code/link'+i}));
  assert.equal(format(linked,'addressLink','https://example.test'),
    'one@example.test--https://example.test/code/link0\ntwo@example.test--https://example.test/code/link1');
  assert.equal(format(linked,'bundle','https://example.test'),
    'one@example.test--first--https://example.test/code/link0\ntwo@example.test--second--https://example.test/code/link1');
  const csv=require('node:vm').runInNewContext(actions.slice(actions.indexOf('function aliasColumns('),
    actions.indexOf('function formatAliasCopy('))+'\nformattedAliasRows');
  assert.equal(csv([{address:'=x"z@example.test',path:'/code/sample'}],'addressLink','https://example.test',true),
    '\uFEFF"address","codeLink"\r\n"\'=x""z@example.test","https://example.test/code/sample"');
  assert.equal(format(rows,'pair'),pairs);
  assert.equal(format(rows,'address'),'one@example.test\ntwo@example.test');
  assert.equal(format(rows,'token'),'first\nsecond');
  assert.equal(format(rows,'url','https://example.test'),'https://example.test/\n'+pairs);
});

async function fixture(t) {
  for (const key of ['MASTER_KEY_HEX','TOKEN_PEPPER_HEX']) process.env[key] = randomBytes(32).toString('hex');
  const {pool, digest, initDatabase} = require('../src/lib');
  const {createAlias} = require('../src/mailboxes');
  const db = new PGlite();
  t.after(() => db.close());
  const query = pool.query = async (sql, params) => {
    if (!params && sql.includes(';')) return db.exec(sql);
    const result = await db.query(sql, params);
    return {rows:result.rows, rowCount:result.rows.length || result.affectedRows};
  };
  pool.connect = async () => ({query,release() {}});
  const rows = async (sql, params) => (await query(sql, params)).rows;
  await initDatabase();
  await query("INSERT INTO users(email,password_hash) VALUES ('admin@example.test','fixture')");
  await query("INSERT INTO sessions(id_hash,user_id,csrf_token,expires_at) VALUES ($1,1,'csrf',now()+interval '1 hour')",[digest('session')]);
  const server = require('../src/server').listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:'+server.address().port;
  await query("INSERT INTO mail_accounts(email,app_password_encrypted) VALUES('owner@example.test','fixture')");
  const seed = n => createAlias(pool,1,'alias'+n+'@example.test','组 '+n);
  return {seed,base,rows,query,initDatabase};
}

test('admin copy, export and distribution use independent state and bind to key versions', async t => {
  const {seed,base,rows,query,initDatabase} = await fixture(t);
  const first = await seed(1);
  const second = await seed(2);
  await seed(3);
  // Simulate a database predating the manual distribution fields.
  await query('ALTER TABLE aliases DROP COLUMN distributed_at, DROP COLUMN distribution_note');
  await query('UPDATE aliases SET exported_at=now() WHERE id=3');
  await initDatabase();

  const request = async (path, body, status=200, headers={}, method=body?'POST':'GET') => {
    const response = await fetch(base+'/api/admin/'+path,{
      method,headers:{Cookie:'cv_session=session','Content-Type':'application/json','X-CSRF-Token':'csrf',...headers},
      body:body && JSON.stringify(body)
    });
    const result = await response.json();
    assert.equal(response.status,status,path+' '+(result.error || ''));
    if (status!==200) assert.equal(result.aliases,undefined);
    if (path==='aliases/copy' && status===200) assert.match(response.headers.get('cache-control'),/no-store/);
    return result;
  };
  const list = async (filter='') => (await request('lists/aliases?'+filter)).rows;
  const distribution = (items,distributed,note) => request('aliases/distribution',{items,distributed,note});
  const confirm = ({exportToken}) => request('aliases/export/confirm',{exportToken});
  const items = [{id:2,version:1},{id:1,version:1}];
  const initial = await list('status=undistributed');
  assert.equal(initial.length,3);
  assert.ok(initial[0].exported_at);
  assert.equal(initial[0].distribution_note,'');
  assert.ok(!JSON.stringify(initial).includes(first.token));
  await request('aliases/copy',{items},401,{Cookie:''});
  await request('aliases/distribution',{items,distributed:true},403,{'X-CSRF-Token':''});
  for (const invalid of [[],[items[0],items[0]],[{id:1}],Array.from({length:501},(_,i)=>({id:i+1,version:1}))]) {
    await request('aliases/copy',{items:invalid},400);
  }
  await request('aliases/distribution',{items,distributed:true,note:'x'.repeat(161)},400);
  const copy = await request('aliases/copy',{items});
  assert.deepEqual(copy.aliases.map(a=>a.token),[second.token,first.token]);
  assert.equal(copy.exportToken,'');
  assert.equal((await rows('SELECT * FROM alias_export_batches')).length,0);
  assert.deepEqual(await list(),initial);

  await distribution([items[0]],true,'order-22');
  const [sent] = await list('keyword=order-22');
  assert.ok(sent.distributed_at);
  assert.equal(sent.exported_at,null);
  await distribution(items,true);
  assert.equal((await list('status=distributed')).length,2);
  assert.equal((await list('keyword=order-22'))[0].distributed_at,sent.distributed_at);
  await distribution([items[1]],false);
  assert.equal((await request('aliases/export?mode=new')).aliases.length,2);
  const undistributed = await request('aliases/export?mode=undistributed');
  assert.deepEqual(undistributed.aliases.map(a=>a.address),['alias1@example.test','alias3@example.test']);
  assert.equal((await confirm(undistributed)).confirmed,1);
  assert.equal((await confirm(undistributed)).confirmed,0);
  assert.equal((await list('status=undistributed')).length,2);
  const selected = await request('aliases/export/selected',{items});
  assert.deepEqual(selected.aliases,copy.aliases);
  assert.equal((await request('aliases/export?mode=new')).aliases.length,1);
  assert.equal((await confirm(selected)).confirmed,1);
  assert.equal((await request('aliases/export?mode=new')).aliases.length,0);
  assert.equal((await list('status=distributed'))[0].distribution_note,'order-22');
  await distribution(items,false);
  assert.ok((await list()).every(a=>!a.distributed_at && !a.distribution_note && a.exported_at));

  await distribution(items,true,'private note');
  const all = await request('aliases/export?mode=all');
  assert.equal(all.aliases.length,3);
  await request('aliases/1/regenerate',{});
  for (const path of ['copy','export/selected','distribution']) {
    await request('aliases/'+path,{items,distributed:false},409);
  }
  assert.equal((await list('status=distributed'))[0].distribution_note,'private note');
  await request('aliases/2',{mailAccountId:1,address:'changed@example.test',confirmRebind:true},200,{},'PATCH');
  assert.equal((await confirm(all)).confirmed,0);
  const reset = (await list()).slice(1);
  assert.ok(reset.every(a=>!a.distributed_at && !a.distribution_note && !a.exported_at && a.key_version===2));
  const logs = JSON.stringify(await rows('SELECT * FROM audit_logs'));
  assert.ok(!logs.includes(first.token) && !logs.includes('private note'));

  await query("UPDATE aliases SET token_expires_at=now()+interval '2 days' WHERE id=1");
  await query("UPDATE aliases SET token_expires_at=now()-interval '1 hour' WHERE id=2");
  await query("UPDATE aliases SET enabled=false WHERE id=3");
  for (const [status,id] of [['expiring',1],['expired',2],['disabled',3]]) {
    assert.deepEqual((await list('status='+status)).map(a=>Number(a.id)),[id]);
  }
  await request('aliases/copy',{items:[{id:2,version:2}]},409);
  await request('aliases/copy',{items:[{id:3,version:1}]},409);
  await query('UPDATE aliases SET token_encrypted=NULL WHERE id=1');
  await request('aliases/copy',{items:[{id:1,version:2}]},409);
  const report = await request('aliases/export?mode=all');
  assert.deepEqual([report.disabled,report.expired,report.skipped],[1,1,1]);
  assert.equal((await confirm(report)).confirmed,1);
  assert.equal((await list('status=expiring'))[0].exported_at,null);
});

test('single links return only the latest live code and can be revoked independently', async t => {
  const {seed,base,rows,query,initDatabase} = await fixture(t);
  const {encrypt} = require('../src/lib');
  const first = await seed(1);
  await seed(2);
  await query('ALTER TABLE aliases DROP COLUMN code_link_digest, DROP COLUMN code_link_encrypted, DROP COLUMN code_link_revision');
  await initDatabase();
  const admin = async (path,body,status=200,headers={},method=body?'POST':'GET') => {
    const res = await fetch(base+'/api/admin/'+path,{
      method,headers:{Cookie:'cv_session=session','Content-Type':'application/json','X-CSRF-Token':'csrf',...headers},
      body:body && JSON.stringify(body)
    });
    assert.equal(res.status,status,path);
    if (path==='aliases/code-links' && status===200) assert.match(res.headers.get('cache-control'),/no-store/);
    return res.json();
  };
  const links = (items,action='copy',status=200,headers) => admin('aliases/code-links',{items,action},status,headers);
  const read = async (path,status,code=null) => {
    const res = await fetch(base+path);
    assert.match(res.headers.get('cache-control'),/no-store/);
    assert.match(res.headers.get('content-type'),/application\/json/);
    assert.equal(res.status,({invalid:404,limited:429})[status] || 200);
    if (status==='limited') assert.ok(Number(res.headers.get('retry-after'))>0);
    assert.deepEqual(await res.json(),{status,code});
  };
  const a={id:1,version:1,linkRevision:0};
  const b={...a,id:2};
  await links([a],'copy',401,{Cookie:''});
  await links([a],'revoke',403,{'X-CSRF-Token':''});
  for (const items of [[],[a,a],[null],[{id:1,version:1}],Array.from({length:501},(_,i)=>({...a,id:i+1}))]) {
    await links(items,'copy',400);
  }
  await links([a],'other',400);
  await read('/code/'+first.token,'invalid');
  await read('/code/cl_bad','invalid');
  await query('UPDATE aliases SET enabled=false WHERE id=2');
  await links([a,b],'export',409);
  assert.equal((await rows('SELECT id FROM aliases WHERE code_link_digest IS NOT NULL')).length,0);
  await query('UPDATE aliases SET enabled=true WHERE id=2');
  const [{path}] = (await links([a])).links;
  assert.match(path,/^\/code\/cl_[A-Za-z0-9_-]{43}$/);
  const result=(await links([b,a],'export')).links;
  assert.deepEqual(result.map(x=>x.address),['alias2@example.test','alias1@example.test']);
  assert.equal(result[1].path,path);
  const other=result[0].path;
  assert.notEqual(other,path);
  const list=await admin('lists/aliases');
  assert.ok(list.rows.every(row=>row.has_code_link && row.code_link_revision===0 && !row.exported_at && !row.distributed_at));
  const stored=JSON.stringify([list,await rows('SELECT * FROM aliases'),await rows('SELECT * FROM audit_logs')]);
  assert.ok(!stored.includes(path.slice(6)) && !stored.includes(other.slice(6)) && !stored.includes(first.token));
  await read(path,'waiting');
  const mail=(uid,code,age,ttl=5,retention=30)=>query(
    `INSERT INTO mail_messages(mail_account_id,alias_id,uid,uid_validity,subject,body_text_encrypted,code_encrypted,
       code_expires_at,received_at,mail_expires_at)
     VALUES (1,1,$1,'test','private',$2,$3,NOW()+$4::int*interval '1 minute',
       NOW()-$5::int*interval '1 minute',NOW()+$6::int*interval '1 minute')`,
    [uid,encrypt('private body'),code && encrypt(code),ttl,age,retention]);
  await mail(1,'012345',2);
  await mail(2,'111111',3);
  await mail(3,'222222',1,-1);
  await mail(4,'333333',1,5,-1);
  await mail(5,null,0);
  await read(path,'received','012345');
  await read(other,'waiting');
  await mail(6,'000007',0);
  await read(path,'received','000007');
  await query('UPDATE mail_accounts SET enabled=false');
  await read(path,'invalid');
  await query('UPDATE mail_accounts SET enabled=true');
  await query("UPDATE aliases SET token_expires_at=now()-interval '1 hour' WHERE id=1");
  await read(path,'invalid');
  assert.equal((await links([a],'revoke')).count,1);
  await query('UPDATE aliases SET token_expires_at=NULL WHERE id=1');
  await read(path,'invalid');
  await links([a],'copy',409);
  const renewed=(await links([{...a,linkRevision:1}])).links[0].path;
  assert.notEqual(renewed,path);
  await read(path,'invalid');
  await read(renewed,'received','000007');
  assert.equal((await admin('aliases/copy',{items:[a]})).aliases[0].token,first.token);
  await admin('aliases/1/regenerate',{});
  await read(renewed,'invalid');
  await read(other,'waiting');
  await admin('aliases/2',{address:'changed@example.test',mailAccountId:1,confirmRebind:true},200,{},'PATCH');
  await read(other,'invalid');
  await seed(3);
  const third=(await links([{...a,id:3}])).links[0].path;
  for (let i=0;i<60;i++) await read(third,'waiting');
  await read(third,'limited');
});

test('link read and automatic issuance are separate, scoped grants, with revocation taking precedence',async t=>{
  const {seed,base,query,rows,initDatabase}=await fixture(t);
  const a=await seed(1);
  await seed(2);
  const admin='/admin/integrations/query';
  const call=async(path,body,token,status=200,method=body?'POST':'GET')=>{
    const headers=token ? {Authorization:'Bearer '+token} : {Cookie:'cv_session=session','X-CSRF-Token':'csrf'};
    const response=await fetch(base+'/api'+path,{method,headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)});
    const data=await response.json();
    assert.equal(response.status,status,path+' '+(data.error || ''));
    return data;
  };
  await call(admin,{enabled:true},null,200,'PATCH');
  const config={name:'Link reader',scopeType:'accounts',scope:[1],days:3,codeLinkOrigin:'https://mail.example.test/'};
  const grant=async(permissions,options={},status=201)=>(await call(admin,{...config,permissions,...options},null,status)).token;
  const list=async token=>(await call('/v1/query/aliases',undefined,token)).items;
  const read=(token,path='1/code',status=200)=>call('/v1/query/aliases/'+path,undefined,token,status);
  const bulk=(token,aliases,status=200,kind='codes')=>call('/v1/query/batch/'+kind,{aliases},token,status);
  const item=(id,linkRevision=0)=>({id,version:1,linkRevision});
  const manage=(action,items,status=200)=>call('/admin/aliases/code-links',{action,items},null,status);
  const lookup=async url=>(await fetch(base+new URL(url).pathname)).status;
  const existing=await grant(['address','code']);
  await query('ALTER TABLE api_keys DROP COLUMN code_link_origin');
  await initDatabase();
  assert.ok(!('codeLink' in (await list(existing))[0]));
  assert.ok(!(await call('/admin/integrations/manage')).permissions.includes('codeLink'));
  await grant(['address','autoCodeLink'],{},400);
  await grant(['codeLink'],{},400);
  for (const codeLinkOrigin of [null,'http://example.test','https://user@other.test','https://example.test/code/']) {
    await grant(['address','codeLink'],{codeLinkOrigin},400);
  }
  const reader=await grant(['address','codeLink']);
  assert.ok((await list(reader)).every(r=>r.codeLink===null));
  await read(reader,'1/code',403);
  const perms=['address','code','body','list','codeLink','autoCodeLink'];
  const key=await grant(perms,{exclusions:{aliases:[2]}});
  await read(key,'2/code',403);
  await bulk(key,[1,2],403);
  assert.equal((await rows('SELECT id FROM aliases WHERE code_link_digest IS NOT NULL')).length,0);
  const page=await list(key);
  assert.equal(page.length,1);
  const link=page[0].codeLink;
  assert.match(link,/^https:\/\/mail\.example\.test\/code\/cl_[\w-]{43}$/);
  assert.equal(await lookup(link),200);
  assert.ok(!('queryKey' in page[0]));
  assert.equal((await read(key)).codeLink,link);
  assert.equal((await read(key,'1/messages')).codeLink,link);
  assert.deepEqual((await bulk(key,[1,1])).items.map(r=>r.codeLink),[link,link]);
  assert.equal((await bulk(key,[1],200,'messages')).items[0].codeLink,link);
  assert.equal((await list(reader))[0].codeLink,link);
  assert.ok(!('codeLink' in await read(existing)));
  const withKeys=await grant(['aliasKey','codeLink'],{scopeType:'aliases',scope:[1]});
  assert.equal((await read(withKeys,'1/key')).queryKey,a.token);
  assert.equal((await read(withKeys,'1/key')).codeLink,link);
  assert.equal((await bulk(withKeys,[1],200,'keys')).items[0].codeLink,link);
  await seed(3);
  assert.equal((await list(key)).length,2);
  const filtered=async status=>(await call('/admin/lists/aliases?status='+status)).rows.map(r=>Number(r.id));
  assert.deepEqual(await filtered('linked'),[3,1]);
  assert.deepEqual(await filtered('unlinked'),[2]);
  assert.equal((await manage('rotate',[item(1),item(3)])).count,2);
  assert.equal(await lookup(link),404);
  const next=(await read(key)).codeLink;
  assert.notEqual(next,link);
  await manage('rotate',[item(1)],409);
  await manage('revoke',[item(1,1),item(3,1)]);
  assert.equal(await lookup(next),404);
  assert.ok((await list(key)).every(r=>r.codeLink===null));
  assert.equal((await read(key)).codeLink,null);
  assert.equal((await read(withKeys,'1/key')).queryKey,a.token);
  const manual=await manage('copy',[item(1,2)]);
  assert.equal((await read(key)).codeLink,'https://mail.example.test'+manual.links[0].path);
  await call('/admin/aliases/1/regenerate',{});
  assert.equal((await read(key)).codeLink,null);
  const logs=JSON.stringify(await rows('SELECT * FROM audit_logs'));
  assert.ok(!logs.includes('cl_') && !logs.includes(a.token) && !logs.includes(key));
  assert.ok(logs.includes('+autoCodeLink') && logs.includes('+codeLink'));
  await query("INSERT INTO aliases(mail_account_id,address) SELECT 1,'more'||n||'@example.test' FROM generate_series(1,52) n");
  const auto=await grant(['address','autoCodeLink','codeLink'],{scopeType:'all',scope:[],exclusions:{aliases:[1,2,3]}});
  const page1=await call('/v1/query/aliases',undefined,auto);
  assert.equal(page1.nextOffset,50);
  const page2=await call('/v1/query/aliases?offset='+page1.nextOffset,undefined,auto);
  assert.equal(page2.nextOffset,null);
  assert.equal(page2.items.length,2);
  const allLinks=[...page1.items,...page2.items].map(r=>r.codeLink);
  assert.ok(allLinks.every(Boolean) && new Set(allLinks).size===52);
  const {digest,pool}=require('../src/lib');
  const [{id}]=await rows('SELECT id FROM api_keys WHERE token_digest=$1',[digest(auto)]);
  await call(admin+'/'+id,{...config,permissions:['address']},null,200,'PATCH');
  assert.ok((await list(auto)).every(row=>!('codeLink' in row)));
  await query('UPDATE mail_accounts SET enabled=false WHERE id=1');
  assert.ok((await list(reader)).every(r=>r.codeLink===null));
  await query('UPDATE mail_accounts SET enabled=true WHERE id=1');
  const oldQuery=pool.query;
  let changed=false;
  try {
    pool.query=async (sql,params)=>{
      const result=await oldQuery(sql,params);
      if (!changed && sql.includes('AS active FROM aliases a')) {
        changed=true;
        await oldQuery("UPDATE api_keys SET revision=revision+1,permissions=ARRAY['code'] WHERE token_digest=$1",[digest(key)]);
      }
      return result;
    };
    assert.equal((await read(key,'4/code')).codeLink,null);
    assert.ok(changed);
  } finally { pool.query=oldQuery; }
  assert.ok(!('codeLink' in await read(key,'4/code')));
});
