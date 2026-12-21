'use strict';

const assert = require('node:assert/strict');
const { encrypt, decrypt } = require('../src/lib');
const { processReconciliation } = require('../src/reconciliation');
const { graphPage, graphEndpoint } = require('../src/microsoft');
const { syncFolder, processMessage } = require('../src/worker');
const { syncSources } = require('../src/sources');

module.exports = async function extensions({t,call,query,one,db}) {
  await t.test('limited management keys provision only approved pending accounts', async () => {
    const admin = 'admin/integrations/manage';
    await call(admin,{enabled:true},'PATCH');
    const grant = {name:'scoped',days:1,scope:[],permissions:['list','accountStatus','accountCreate','accountImport','accountDelete','accountEdit']};
    await call(admin,grant,'POST',400);
    const email = 'newmain@example.test';
    const {token} = await call(admin,{...grant,allowedEmails:email+'\nothermain@example.test'},'POST',201);
    const path = 'v1/manage/accounts';
    const request = (body,method='POST',status=200,suffix='')=>call(path+suffix,body,method,status,token);
    const first = {email,provider:'outlook'};
    await request({...first,email:'wrong@example.test'},'POST',403);
    await request({...first,password:'reject'},'POST',400);
    const {created:[id]} = await request(first);
    assert.equal((await request(first)).skipped,1);
    await request({items:[{email:'othermain@example.test',provider:'gmail'}]},'POST',200,'/import');
    const records = await request(undefined,'GET');
    assert.equal(records.items.length,2);
    assert.ok(records.items.every(i=>!i.enabled && i.status==='pending_auth'));
    await request({enabled:true},'PATCH',404,`/${id}/status`);
    await request({label:'fixture'},'PATCH',200,`/${id}`);
    await request({label:'blocked'},'PATCH',403,'/1');
    await request({confirmEmail:'wrong@example.test'},'DELETE',409,`/${id}`);
    await request({confirmEmail:email},'DELETE',200,`/${id}`);
    assert.equal((await request(undefined,'GET')).items.length,1);
  });

  await t.test('scan, confirm, decrypt scoped body, undo only untouched new assignments', async () => {
    const {alias,token} = await call('admin/aliases',{mailAccountId:1,address:'audit@example.test'},'POST',201);
    const foreign = await call('admin/aliases',{mailAccountId:1,address:'foreign@example.test'},'POST',201);
    await query('UPDATE mail_accounts SET enabled=true WHERE id=1');
    const box = 'admin/reconciliation';
    const request = {accountId:1,days:1};
    const mock = {
      mailbox:{uidValidity:65},getMailboxLock:async()=>({release(){}}),search:async()=>[1,2],
      async *fetch(uids) {
        for (const uid of uids) yield {uid,internalDate:new Date(),source:Buffer.from(
          `To: audit@example.test\r\nMessage-ID: <scan${uid}@example.test>\r\n\r\n${'a'.repeat(700)} SecretNeedle`)};
      }
    };
    const run = () => processReconciliation(account=>syncFolder(mock,account,{path:'Audit'},[alias]));
    const {id} = await call(box,request,'POST',202);
    await call(box,request,'POST',409);
    await run();
    const latest = async ()=>(await call(box)).batches[0];
    assert.equal((await latest()).report.folders[0].missing,2);
    await call(box+'/'+id+'/apply',{});
    await call(box+'/'+id+'/apply',{},'POST',409);
    await run();
    assert.equal((await latest()).report.folders[0].added,2);
    const search = {token,keyword:'secretneedle',fullText:true,searchDays:1,limit:1};
    const first = await call('query',search);
    assert.equal(first.messages.length,1);
    assert.ok(first.nextCursor);
    assert.ok(!JSON.stringify(first).toLowerCase().includes('secretneedle'));
    const second = await call('query',{...search,cursor:first.nextCursor});
    assert.notEqual(first.messages[0].id,second.messages[0].id);
    assert.equal((await call('query',{...search,fullText:false})).messages.length,0);
    assert.equal((await call('query',{...search,token:foreign.token})).messages.length,0);
    await call('query',{...search,searchDays:-2},'POST',400);
    await query("UPDATE mail_messages SET assignment_locked=true WHERE message_id='<scan1@example.test>'");
    assert.equal((await call(box+'/'+id+'/undo',{})).detached,1);
    assert.equal((await call('query',search)).nextCursor,null);
    await call(box,request,'POST',202);
    await run();
    assert.equal((await latest()).report.folders[0].missing,0);
  });

  await t.test('bounded search continues after a full scan with identical submillisecond timestamps',async()=>{
    const {alias,token} = await call('admin/aliases',{mailAccountId:1,address:'pages@example.test'},'POST',201);
    await query(`INSERT INTO mail_messages(mail_account_id,alias_id,uid,uid_validity,message_id,mail_expires_at,received_at,body_text_encrypted)
      SELECT 1,$1,i,'search','page-'||i,now()+interval '1 day',date_trunc('second',now())+interval '123 microseconds',
      CASE WHEN i=1 THEN $2 ELSE NULL END FROM generate_series(1,101) i`,[alias.id,encrypt('hidden match')]);
    const search={token,fullText:true,keyword:'hidden match'};
    const page=await call('query',search);
    assert.equal(page.messages.length,0);
    assert.ok(page.nextCursor);
    const next=await call('query',{...search,cursor:page.nextCursor});
    assert.equal(next.messages.length,1);
    assert.equal(next.nextCursor,null);
    const bad=Buffer.from(JSON.stringify({receivedAt:'invalid',id:1})).toString('base64url');
    await call('query',{...search,cursor:bad},'POST',400);
  });

  await t.test('OAuth state is single-use, IMAP and Graph have separate credentials and cursors', async t => {
    const email='oauth@example.test';
    const env = {MS_CLIENT_ID:'test-client',MS_CLIENT_SECRET:'fixture',DOMAIN:'example.test'};
    for (const [key,value] of Object.entries(env)) {
      const previous=process.env[key];
      process.env[key]=value;
      t.after(()=>{if (previous===undefined) delete process.env[key]; else process.env[key]=previous;});
    }
    const original=globalThis.fetch;
    const {ImapFlow} = require('imapflow');
    t.mock.method(ImapFlow.prototype,'connect',async function(){assert.equal(this.options.auth.accessToken,'access');});
    t.mock.method(ImapFlow.prototype,'getMailboxLock',async()=>({release(){}}));
    t.mock.method(ImapFlow.prototype,'logout',async()=>{});
    let refreshed=false;
    t.mock.method(globalThis,'fetch',async(url,options)=>{
      const target=new URL(url);
      if (target.hostname==='127.0.0.1') return original(url,options);
      if (target.hostname==='login.microsoftonline.com') {
        if (options.body.get('grant_type')==='refresh_token') refreshed=true;
        else assert.ok(options.body.get('code_verifier'));
        return Response.json({access_token:'access',refresh_token:'refresh',expires_in:3600});
      }
      assert.equal(target.hostname,'graph.microsoft.com');
      assert.equal(options.headers.Authorization,'Bearer access');
      if (target.pathname==='/v1.0/me') return Response.json({mail:email});
      if (target.pathname.endsWith('/$value')) return new Response('To: unknown@example.test\r\nMessage-ID: <graph@example.test>\r\n\r\nSample');
      return Response.json({value:[{id:'abc',receivedDateTime:new Date().toISOString()}],'@odata.deltaLink':graphEndpoint+'?cursor=2'});
    });
    const start='admin/microsoft/start';
    await call(start,{email,kind:'graph'},'POST',409);
    for (const kind of ['imap','graph']) {
      const url = new URL((await call(start,{email,kind})).url);
      assert.equal(url.searchParams.get('code_challenge_method'),'S256');
      const fields={code:'test-code',state:url.searchParams.get('state')};
      await call('admin/microsoft/finish',fields);
      await call('admin/microsoft/finish',fields,'POST',400);
    }
    const account=await one("SELECT * FROM mail_accounts WHERE email='oauth@example.test'");
    assert.notEqual(account.oauth_refresh,'refresh');
    await query("UPDATE api_sources SET oauth_expires=now() WHERE oauth_access IS NOT NULL");
    await syncSources(processMessage,10000);
    const source=await one('SELECT * FROM api_sources WHERE oauth_access IS NOT NULL');
    assert.ok(refreshed);
    assert.equal(decrypt(source.graph_cursor),graphEndpoint+'?cursor=2');
    assert.ok(await one("SELECT id FROM mail_messages WHERE message_id='<graph@example.test>'"));
    await assert.rejects(graphPage({...source,graph_cursor:encrypt('https://example.test/bad')},1,1000),/分页地址/);
    await call('admin/microsoft/'+account.id,undefined,'DELETE');
    assert.equal((await one("SELECT enabled FROM mail_accounts WHERE email='oauth@example.test'")).enabled,false);
    assert.ok(await one('SELECT id FROM api_sources WHERE oauth_access IS NOT NULL'));
    await call('admin/integrations/provider/'+source.id,undefined,'DELETE');
  });

  await t.test('maintenance eligibility, singleton, retention and audit date filters',async()=>{
    const url = 'admin/maintenance';
    await call(url,{operation:'backup'},'POST',503);
    const {version}=await call('admin/system');
    await call('admin/system',{poll:15,refresh:60,retention:31},'PATCH',400);
    await call('admin/system',{poll:15,refresh:60,retention:4},'PATCH');
    assert.equal((await call('admin/state')).mailRetentionDays,4);
    await query("INSERT INTO runtime_status(service,detail) VALUES ('maintenance',$1)",[JSON.stringify({version:'9.0.0',from:version})]);
    await query("UPDATE system_settings SET release_version='9.0.0',check_error=''");
    await call(url,{operation:'upgrade',target:'1.0.0'},'POST',409);
    await call(url,{operation:'upgrade',target:'9.0.0'},'POST',202);
    await call(url,{operation:'verify'},'POST',409);
    assert.equal((await call('admin/system')).jobs[0].operation,'upgrade');
    const logs='admin/lists/audit?keyword=upgrade_queued';
    await call(logs+'&from=2000-02-31',undefined,'GET',400);
    assert.equal((await call(logs+'&from=2000-01-01&to=2099-01-01&result=other')).rows.length,1);
    assert.equal((await call(logs+'&result=error')).rows.length,0);
  });
  await t.test('host SQL claims one request, publishes progress and records the outcome',async()=>{
    const {tick}=require('../scripts/maintenance.cjs');
    const statements=[];
    const job=await one("SELECT id,operation,target FROM maintenance_jobs WHERE status='queued'");
    const ops={
      sql(text){
        statements.push(text);
        if (text.includes('RETURNING json_build_object')) return JSON.stringify(job);
      },
      readApproval:()=>null, prior:()=>null,
      preflight(){throw new Error('manifest no longer approved');}
    };
    await tick(ops);
    for (const statement of statements) await db.exec(statement);
    assert.equal((await call('admin/system')).jobs[0].status,'failed');
    assert.equal((await call('admin/lists/audit?keyword=upgrade_failed&result=error')).rows.length,1);
    await query("UPDATE runtime_status SET heartbeat_at=now()-interval '2 minutes' WHERE service='maintenance'");
    await call('admin/maintenance',{operation:'backup'},'POST',503);
  });

  await t.test('isolated database snapshot can be loaded separately',async()=>{
    const {PGlite}=require('@electric-sql/pglite');
    const restored=new PGlite({loadDataDir:await db.dumpDataDir()});
    try {
      const sql='SELECT count(*)::int AS n FROM mail_messages';
      assert.deepEqual((await restored.query(sql)).rows[0],await one(sql));
      await restored.exec('DELETE FROM maintenance_jobs');
      assert.ok(await one('SELECT id FROM maintenance_jobs'));
    } finally {await restored.close();}
  });
};
