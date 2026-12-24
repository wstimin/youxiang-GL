'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {randomBytes} = require('node:crypto');
const {once} = require('node:events');
const {PGlite} = require('@electric-sql/pglite');

test('an open inbox drops expired rows and their selected body on the next poll', () => {
  const source = require('node:fs').readFileSync('public/query.js','utf8');
  const removed = [];
  const state = {filter:'all',resultsVisible:true,selectedId:1,selectedAt:1000,cursor:'page'};
  const buttons = [1000,2000].map(received => ({
    dataset:{received:String(received)}, remove() { removed.push(received); }
  }));
  const update = require('node:vm').runInNewContext(source.slice(source.indexOf('function updateMailbox('),
    source.indexOf('function renderMailSessionSummary('))+'\nupdateMailbox', {
    mailState:state, mailMessageList:{querySelectorAll:()=>buttons},
    resetMailDetail:current => { current.selectedId = null; },
    renderMailSessionSummary() {}, updateMailListState() {}
  });
  update({mailbox:{oldestMessageAt:new Date(2000).toISOString(),totalMessages:1}});
  assert.deepEqual(removed,[1000]);
  assert.equal(state.selectedId,null);
  assert.equal(state.cursor,null);
  buttons.shift();
  update({mailbox:{oldestMessageAt:null,totalMessages:0}});
  assert.deepEqual(removed,[1000,2000]);
});

test('retention follows original delivery time across providers, upgrades and settings changes', async t => {
  for (const key of ['MASTER_KEY_HEX','TOKEN_PEPPER_HEX']) process.env[key] = randomBytes(32).toString('hex');
  process.env.MAIL_RETENTION_DAYS = '7';
  const {pool, digest, initDatabase, cleanExpired, applyMailRetention, transaction} = require('../src/lib');
  const {createAlias} = require('../src/mailboxes');
  const {processMessage} = require('../src/worker');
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
  await query("SET TIME ZONE 'America/New_York'");
  await query("INSERT INTO users(email,password_hash) VALUES ('admin@example.test','fixture')");
  await query("INSERT INTO sessions(id_hash,user_id,csrf_token,expires_at) VALUES ($1,1,'csrf',now()+interval '1 hour')",[digest('session')]);
  const server = require('../src/server').listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  const call = async (path, body, status=200) => {
    const response = await fetch('http://127.0.0.1:'+server.address().port+'/api/'+path, {
      method: !body ? 'GET' : path==='admin/system' ? 'PATCH' : 'POST',
      headers: {'Content-Type':'application/json',Cookie:'cv_session=session','X-CSRF-Token':'csrf'},
      body:JSON.stringify(body)
    });
    assert.equal(response.status,status,path);
    return response.json();
  };
  const save = retention => call('admin/system',{poll:15,refresh:15,retention});
  const deadlines = () => rows(`SELECT subject, EXTRACT(EPOCH FROM mail_expires_at-received_at)::int AS seconds
    FROM mail_messages ORDER BY id`);
  const tokens = [];
  const providers = ['gmail','icloud','outlook','api'];
  for (const provider of providers) {
    const [account] = await rows("INSERT INTO mail_accounts(email,provider,app_password_encrypted) VALUES ($1,$2,'fixture') RETURNING id",[provider+'@example.test',provider]);
    const {alias,token} = await createAlias(pool,account.id,'alias-'+provider+'@example.test','');
    tokens.push(token);
    for (const age of [25,24,23]) {
      await query(`INSERT INTO mail_messages(mail_account_id,alias_id,uid,uid_validity,message_id,subject,received_at,mail_expires_at,code_expires_at)
        VALUES ($1,$2,$3::bigint,'1',$4,$4,NOW()-$3::bigint*interval '1 hour',NOW()+interval '6 days',NOW()-interval '1 hour')`,
        [account.id,alias.id,age,provider+age]);
    }
  }
  await query(`INSERT INTO verification_messages(mail_account_id,message_key,received_at,mail_expires_at,expires_at)
    SELECT 1,subject,received_at,mail_expires_at,code_expires_at FROM mail_messages WHERE mail_account_id=1`);
  await query(`INSERT INTO unmatched_messages(mail_account_id,message_key,received_at)
    VALUES (1,'unmatched',NOW()-interval '25 hours')`);

  await t.test('an existing one-day installation is corrected on startup without another save', async () => {
    await query('UPDATE system_settings SET retention_days=1, applied_retention_days=NULL');
    await initDatabase();
    const expected = providers.map(p => ({subject:p+'23',seconds:86400}));
    assert.deepEqual(await deadlines(),expected);
    assert.deepEqual(await rows('SELECT message_key FROM verification_messages'),[{message_key:'gmail23'}]);
    assert.deepEqual(await rows('SELECT id FROM unmatched_messages'),[]);
    await initDatabase();
    assert.deepEqual(await deadlines(),expected);
    assert.equal((await call('admin/messages')).messages.length,4);
    const {results} = await call('query/batch-inbox',{tokens});
    assert.deepEqual(results.map(x=>x.messages.map(m=>m.subject)),providers.map(p=>[p+'23']));
    const single = await call('query',{token:tokens[0]});
    assert.deepEqual(single.messages.map(x=>x.subject),['gmail23']);
    assert.equal(single.mailbox.oldestMessageAt,single.messages[0].receivedAt);
    await call('admin/messages/1',undefined,404);
    await call('query/message',{token:tokens[0],messageId:1},404);
  });

  await t.test('extending the window preserves only unexpired history and leaves code expiry untouched', async () => {
    const codes = () => rows('SELECT id,code_expires_at FROM mail_messages ORDER BY id');
    const before = await codes();
    await query(`INSERT INTO mail_messages(mail_account_id,uid,uid_validity,message_id,received_at,mail_expires_at)
      VALUES(1,99,'1','expired',NOW()-interval '25 hours',NOW()-interval '1 hour')`);
    await save(3);
    assert.deepEqual(await codes(),before);
    assert.deepEqual((await deadlines()).map(x=>x.seconds),[259200,259200,259200,259200]);
    assert.deepEqual(await rows("SELECT mail_expires_at=received_at+interval '72 hours' AS ok FROM verification_messages"),[{ok:true}]);
  });

  await t.test('shortening is atomic and stale worker settings cannot reinsert expired mail', async () => {
    const [folder] = await rows("SELECT id,path FROM mail_folders WHERE mail_account_id=1 AND path='INBOX'");
    const aliases = await rows('SELECT * FROM aliases WHERE mail_account_id=1');
    const send = age => processMessage({id:1},folder,{
      uid:101,internalDate:new Date(Date.now()-age*3600000),
      source:Buffer.from('To: alias-gmail@example.test\r\nFrom: test@example.test\r\nMessage-ID: <fixture@example.test>\r\nSubject: fixture\r\n\r\nBody')
    }, aliases,'1');
    assert.ok(await send(36));
    assert.equal((await deadlines()).length,5);
    await assert.rejects(transaction(async db => {
      await db.query('UPDATE system_settings SET retention_days=1');
      await applyMailRetention(db);
      throw new Error('abort policy change');
    }),/abort policy change/);
    assert.equal((await deadlines()).length,5);
    assert.equal((await call('admin/system')).retention,3);
    await save(1);
    assert.equal((await deadlines()).length,4);
    assert.equal(await send(36),undefined);
    assert.deepEqual(await rows('SELECT uid FROM mail_message_locations WHERE uid=101'),[]);
    assert.equal((await call('admin/mailbox-tree')).accounts.every(a=>a.message_count===1),true);
    assert.equal((await call('admin/lists/aliases')).rows.every(a=>a.message_count===1),true);
    assert.equal((await call('admin/lists/unmatched')).rows.length,0);
    assert.ok(await send(1));
    assert.equal((await deadlines()).at(-1).seconds,86400);
  });

  await t.test('expired mail is hidden even before the periodic delete',async () => {
    await query('UPDATE mail_messages SET mail_expires_at=NOW() WHERE mail_account_id=1');
    assert.equal((await call('query',{token:tokens[0]})).messages.length,0);
    assert.equal((await call('admin/messages?mailAccountId=1')).messages.length,0);
    const [alias] = (await call('admin/lists/aliases?accountId=1')).rows;
    assert.equal(alias.message_count,0);
    assert.equal(alias.last_received_at,null);
    await cleanExpired();
    assert.equal((await deadlines()).length,3);
  });
});
