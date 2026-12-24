'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { once } = require('node:events');
const { findAlias } = require('../src/extract');

test('routing rejects sender, subject, body, disabled and ambiguous recipients', () => {
  const a = { address: 'a@example.test' }, b = { address: 'b@example.test' };
  const aliases = [a, b];
  assert.equal(findAlias('From: a@example.test\nTo: B@example.test', aliases), b);
  assert.equal(findAlias('Cc: Test\r\n <a@example.test>', aliases), a);
  assert.equal(findAlias('Subject: a@example.test\n\nTo: b@example.test', aliases), null);
  assert.equal(findAlias('To: a@example.test\nDelivered-To: b@example.test', aliases), null);
  assert.equal(findAlias('X-Original-To: a@example.test', [{ ...a, enabled: false }]), null);
});

test('mail lifecycle in isolated PostgreSQL', async t => {
  for (const key of ['MASTER_KEY_HEX', 'TOKEN_PEPPER_HEX']) process.env[key] = randomBytes(32).toString('hex');
  const { pool, initDatabase, digest, cleanExpired } = require('../src/lib');
  const { syncFolder } = require('../src/worker');
  const app = require('../src/server');
  const db = new PGlite();
  t.after(() => db.close());
  const query = pool.query = async (sql, args) => {
    if (!args && sql.includes(';')) return db.exec(sql);
    const result = await db.query(sql, args);
    return { rows: result.rows, rowCount: result.rows.length || result.affectedRows };
  };
  pool.connect = async () => ({ query, release() {} });
  const one = async sql => (await query(sql)).rows[0];
  await initDatabase();
  await query("INSERT INTO users(email, password_hash) VALUES ('admin@example.test','fixture')");
  await query("INSERT INTO sessions(id_hash,user_id,csrf_token,expires_at) VALUES ($1,1,'csrf',now()+interval '1 hour')", [digest('session')]);
  await query("INSERT INTO mail_accounts(email, app_password_encrypted) VALUES ('main@example.test','fixture')");
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const call = async (path, body, method = body ? 'POST' : 'GET', expected = 200, bearer) => {
    const headers = bearer ? { Authorization: 'Bearer ' + bearer } : { Cookie: 'cv_session=session', 'X-CSRF-Token': 'csrf' };
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path,
      { method, body: JSON.stringify(body), headers: { ...headers, 'Content-Type': 'application/json' } });
    const data = await response.json();
    assert.equal(response.status, expected, path + ' ' + (data.error || ''));
    return data;
  };
  await call('admin/mail-account', { email:'main@example.test', provider:'gmail', appPassword:'test-only' }, 'POST', 409);
  await call('admin/mail-account/1', { email:'other@example.test', provider:'icloud' }, 'PATCH', 409);
  assert.equal((await one('SELECT provider FROM mail_accounts')).provider, 'icloud');
  const alias = { address: 'a@example.test', mailAccountId: 1 };
  const { token } = await call('admin/aliases', alias, 'POST', 201);
  await t.test('mail refresh accepts 15–300 seconds and migrates legacy 60 only once', async () => {
    const previous = process.env.PUBLIC_MAIL_REFRESH_SECONDS;
    const read = async () => (await call('query',{token})).mailbox.refreshAfterSeconds;
    const save = (refresh, status=200) => call('admin/system',{poll:15,refresh},'PATCH',status);
    try {
      delete process.env.PUBLIC_MAIL_REFRESH_SECONDS;
      assert.equal((await call('admin/system')).refresh,15);
      assert.equal(await read(),15);
      for (const value of [14,15.5,301]) await save(value,400);
      for (const value of [300,15]) {
        await save(value);
        assert.equal((await call('admin/system')).refresh,value);
        assert.equal(await read(),value);
      }
      for (const [stored,env,expected] of [[60,45,15],[null,60,15],[90,60,90],[null,45,45]]) {
        process.env.PUBLIC_MAIL_REFRESH_SECONDS=String(env);
        await query("DELETE FROM data_migrations WHERE name='mail-refresh-15'");
        await query('UPDATE system_settings SET refresh_seconds=$1',[stored]);
        await initDatabase();
        assert.equal(await read(),expected);
        assert.equal((await call('admin/system')).refresh,expected);
      }
      await save(60);
      await initDatabase();
      assert.equal(await read(),60);
    } finally {
      if (previous === undefined) delete process.env.PUBLIC_MAIL_REFRESH_SECONDS;
      else process.env.PUBLIC_MAIL_REFRESH_SECONDS=previous;
      await query('UPDATE system_settings SET refresh_seconds=NULL');
    }
  });
  const aliases = (await query('SELECT * FROM aliases')).rows;
  const messages = [];
  const client = {
    mailbox: { uidNext: 1, uidValidity: 10 },
    getMailboxLock: async () => ({ release() {} }),
    search: async () => messages.map(m => m.uid),
    async *fetch(range) {
      for (const msg of messages) {
        if (Array.isArray(range) ? range.includes(msg.uid) : msg.uid >= parseInt(range)) yield msg;
      }
    }
  };
  const sync = days => syncFolder(client, { id: 1, backfill_days: days }, { path: 'INBOX' }, aliases);
  const signals = [];
  const unsubscribe = await db.listen('codemail_code', payload => signals.push(payload));
  await sync();
  for (const uid of [1, 2]) {
    const raw = 'From: team@example.test\r\nTo: a@example.test\r\nSubject: Project' + uid +
      ' verification code: 12345' + uid + '\r\nMessage-ID: <' + uid + '@example.test>\r\n\r\nHello';
    messages.push({ uid, internalDate: new Date(), source: Buffer.from(raw) });
    client.mailbox.uidNext++;
    await sync();
  }
  await sync(7);
  const tag = require('../src/code-watch').watchTag(digest(token));
  assert.deepEqual(signals,[tag,tag], 'backfill must not notify twice for the same mail');
  await unsubscribe();
  await initDatabase();
  assert.equal((await one('SELECT count(*)::int AS n FROM mail_messages')).n, 2);
  messages.push({ uid: 3 });
  client.mailbox.uidNext++;
  await assert.rejects(sync(), /邮件内容未返回/);
  assert.equal(Number((await one('SELECT last_uid FROM mail_folders')).last_uid), 2);
  await t.test('an incomplete FETCH keeps the cursor while deleted UIDs do not block it', async () => {
    const cursor = async () => Number((await one("SELECT last_uid FROM mail_folders WHERE path='INBOX'")).last_uid);
    const partial = {
      ...client,
      mailbox: {uidValidity:10,uidNext:6},
      async *fetch() {},
      search:async ({uid}) => { assert.equal(uid,'3:5'); return [4]; }
    };
    const check = () => syncFolder(partial,{id:1},{path:'INBOX'},aliases);
    await assert.rejects(check(), /邮件内容未返回/);
    assert.equal(await cursor(),2);
    partial.search = async () => false;
    await assert.rejects(check(), /无法核对/);
    assert.equal(await cursor(),2);
    partial.search = async () => [];
    await check();
    assert.equal(await cursor(),5);
  });
  const batch = async keyword => (await call('query/batch', { tokens: [token], keyword })).results[0];
  await t.test('coalesced queries keep scopes, history, order, pagination and per-request audits', async () => {
    const count = async () => (await one("SELECT count(*)::int n FROM audit_logs WHERE action LIKE 'query_batch%'")).n;
    const before = await count();
    const tokens = [token, 'invalid', token];
    const [codes, inbox, filtered, other] = await Promise.all([
      call('query/batch', {tokens,includePrevious:true}),
      call('query/batch-inbox', {tokens,limitPerMailbox:1}),
      call('query/batch-inbox', {tokens,keyword:'Project1'}),
      call('query/batch', {tokens:[token],keyword:'Project2',includePrevious:true})
    ]);
    assert.equal(await count(),before+4);
    assert.equal(codes.results[0].message.code,'123452');
    assert.equal(codes.results[2].previous.code,'123451');
    assert.equal(other.results[0].previous,undefined);
    assert.equal(codes.results[1].status,'invalid_format');
    assert.equal(inbox.results[1].mailbox,null);
    assert.equal(inbox.results[2].messages.length,1);
    assert.equal(inbox.results[0].mailbox.matchedMessages,2);
    assert.equal(filtered.results[0].mailbox.matchedMessages,1);
    assert.ok(inbox.results[0].nextCursor);
    const page = await call('query/batch-inbox',{tokens:[token],cursor:inbox.results[0].nextCursor});
    assert.equal(page.results[0].messages[0].id,filtered.results[0].messages[0].id);
    assert.equal(page.results[0].nextCursor,null);
  });
  assert.equal((await batch('Project1')).message.code, '123451');
  assert.equal((await batch('missing')).status, 'waiting');
  assert.equal((await call('admin/state')).trend.at(-1).count, 2);
  await call('admin/aliases/1', { ...alias, label: 'updated' }, 'PATCH');
  assert.equal((await batch('Project2')).message.code, '123452');
  await query("UPDATE mail_accounts SET next_retry_at = now() + interval '1 hour'");
  await call('admin/mail-account/1/sync', { days: 2 });
  assert.equal((await one('SELECT next_retry_at FROM mail_accounts')).next_retry_at, null);
  await t.test('UIDVALIDITY reset, folder search failure and duplicate labels keep one message', async () => {
    client.mailbox.uidValidity = 11;
    const search = client.search;
    client.search = async () => false;
    await assert.rejects(sync(), /搜索失败/);
    assert.equal((await one("SELECT history_synced_at FROM mail_folders WHERE path='INBOX'")).history_synced_at, null);
    client.search = search;
    messages.pop();
    client.mailbox.uidNext = 3;
    await sync();
    await syncFolder(client, {id:1}, {path:'All Mail'}, aliases);
    assert.equal((await one("SELECT count(*)::int AS n FROM mail_messages WHERE cardinality(mailbox_paths)=2")).n, 2);
    messages.push({uid:3});
    client.mailbox.uidNext = 4;
  });
  await t.test('history review only flags weak evidence until explicit quarantine', async () => {
    await query('UPDATE mail_messages SET recipients_encrypted=NULL WHERE id=1');
    const report = await call('admin/mail-review');
    assert.equal(report.scanned,2);
    assert.equal(report.flags.length,1);
    assert.equal((await batch('Project1')).status,'received');
    await call('admin/messages/1/quarantine',{aliasId:2},'POST',409);
    await call('admin/messages/1/quarantine',{aliasId:1});
    assert.equal((await batch('Project1')).status,'waiting');
    const pending = await one('SELECT id FROM unmatched_messages');
    const record = 'admin/unmatched/' + pending.id;
    assert.equal((await call(record)).recipients,'');
    await call(record + '/assign', {address:alias.address});
    assert.equal((await batch('Project1')).status,'received');
  });
  await t.test('seven day trends are independent from the recent message list', async () => {
    await query(`INSERT INTO mail_messages(mail_account_id,uid,uid_validity,message_id,mail_expires_at)
      SELECT 1,n,'sample','trend-' || n,now()+interval '1 hour' FROM generate_series(1,62) AS n`);
    const overview = await call('admin/state');
    assert.equal(overview.trend.reduce((sum,row) => sum + row.count,0),64);
    assert.equal(overview.recent.length,10);
    await query("DELETE FROM mail_messages WHERE uid_validity='sample'");
  });

  await t.test('independent switches, scopes, permissions, revoke and expiry', async () => {
    const base = 'admin/integrations/';
    const queryPath = 'v1/query/aliases/1/messages';
    const managePath = 'v1/manage/accounts/1/aliases';
    const issue = async (kind, permissions) => (await call(base + kind,
      { name: 'fixture', days: 10, scope: [1], permissions }, 'POST', 201)).token;
    const list = await issue('query', ['list']);
    const full = await issue('query', ['list', 'body']);
    const manage = await issue('manage', ['list', 'create']);
    const get = (path, token, status = 200) => call(path, undefined, 'GET', status, token);
    await get(queryPath, list, 401);
    await call(base + 'query', { enabled: true }, 'PATCH');
    await get(managePath, manage, 401);
    await call(base + 'manage', { enabled: true }, 'PATCH');
    const { items } = await get(queryPath, list);
    assert.equal(items.length, 2);
    assert.equal(items[0].body, undefined);
    await get(queryPath + '/1', list, 403);
    assert.equal((await get(queryPath + '/1', full)).body, 'Hello');
    await get('v1/query/aliases/2/messages', full, 403);
    await get(queryPath, manage, 401);
    await get(managePath, list, 401);
    await get('v1/manage/accounts/2/aliases', manage, 403);
    const create = () => call(managePath, { address: 'test@example.test' }, 'POST', 200, manage);
    assert.equal((await create()).created.length, 1);
    assert.equal((await create()).skipped, 1);
    assert.equal((await get(managePath, manage)).items[0].token_encrypted, undefined);
    await call(managePath + '/1', undefined, 'DELETE', 403, manage);
    await call(base + 'manage', { enabled: false }, 'PATCH');
    await get(managePath, manage, 401);
    await get(queryPath, list);
    const view = await call(base + 'query');
    assert.equal(view.keys[0].token_digest, undefined);
    assert.ok(view.metrics.failed > 0);
    await call(base + 'query/1', undefined, 'DELETE');
    await get(queryPath, list, 401);
    await query("UPDATE api_keys SET expires_at=now()-interval '1 minute'");
    await get(queryPath, full, 401);
    await query("DELETE FROM aliases WHERE address='test@example.test'");
  });
  await t.test('third-party test connection, cursor and replay with local mock', async () => {
    const { syncSources } = require('../src/sources');
    const { processMessage } = require('../src/worker');
    process.env.MAIL_SOURCE_URL = 'https://example.test/inbox';
    const original = globalThis.fetch;
    const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (typeof url === 'string') return original(url, options);
      assert.equal(options.redirect, 'error');
      const raw = Buffer.from('To: a@example.test\r\nMessage-ID: <test-source@example.test>\r\n\r\nSample').toString('base64');
      return Response.json({ items: [{ uid: 1, raw, receivedAt: new Date().toISOString() }] });
    });
    try {
      await call('admin/integrations/provider', { scope: [1], name:'demo', secret:'local', minutes:5 }, 'POST', 201);
      await syncSources(processMessage, 102400);
      assert.equal((await one('SELECT last_uid::int AS n FROM api_sources')).n, 0);
      await call('admin/integrations/provider', { enabled: true }, 'PATCH');
      await syncSources(processMessage, 102400);
      assert.equal((await one('SELECT last_uid::int AS n FROM api_sources')).n, 1);
      await query('UPDATE api_sources SET next_sync=now(),last_uid=0');
      await syncSources(processMessage, 102400);
      assert.equal((await one('SELECT count(*)::int AS n FROM mail_messages')).n, 3);
    } finally {
      mock.mock.restore();
      delete process.env.MAIL_SOURCE_URL;
    }
  });
  await t.test('restart recovers a claimed row and resumes its own account on retry', async () => {
    const { recoverImports, processImportQueue } = require('../src/worker');
    const { encrypt } = require('../src/lib');
    await query("INSERT INTO mail_import_jobs(admin_id,import_type,total_count) VALUES (1,'mail_accounts',1)");
    await query(`INSERT INTO mail_import_items(job_id,email,app_password_encrypted,status,attempt_count)
      VALUES (1,'resumed@example.test',$1,'validating',1)`, [encrypt('fixture')]);
    await recoverImports();
    assert.equal((await one('SELECT waiting_count FROM mail_import_jobs')).waiting_count, 1);
    await processImportQueue(async () => { throw new Error('timed out'); });
    const item = await one('SELECT * FROM mail_import_items');
    assert.ok(item.mail_account_id);
    assert.equal(item.status, 'retry_wait');
    await query("UPDATE mail_import_items SET status='syncing'");
    await recoverImports();
    const resumed = [];
    await processImportQueue(async account => { resumed.push(account.id); });
    assert.deepEqual(resumed, [item.mail_account_id]);
    assert.equal((await one('SELECT success_count FROM mail_import_jobs')).success_count, 1);
    assert.equal((await one('SELECT count(*)::int AS n FROM mail_accounts')).n, 2);
    assert.equal((await one('SELECT app_password_encrypted FROM mail_import_items')).app_password_encrypted, null);
  });

  await t.test('manual assignment stays in one account and survives replay', async () => {
    const imported = await call('admin/aliases/import', { mailAccountId: 1, aliases: ['review@example.test'] }, 'POST', 201);
    const aliasId = Number(imported.created[0].id);
    const difference = await call('admin/bulk/aliases', { ids:[aliasId, 99999], enabled:false });
    assert.deepEqual(difference.missing, [99999]);
    await call('admin/bulk/aliases', { ids:[aliasId], enabled:true });
    const source = Buffer.from('From: a@example.test\r\nTo: unknown@example.test\r\nMessage-ID: <orphan@example.test>\r\n\r\nSample');
    messages[2] = { uid:3, source, internalDate:new Date() };
    await sync();
    const unmatched = await one('SELECT * FROM unmatched_messages');
    const path = 'admin/unmatched/' + unmatched.id + '/assign';
    const foreign = await call('admin/aliases', { mailAccountId:2, address:'other@example.test' }, 'POST', 201);
    await call(path, { address:foreign.alias.address }, 'POST', 409);
    await call(path, { address:imported.created[0].address });
    await sync(7);
    const record = await one("SELECT * FROM mail_messages WHERE message_id='<orphan@example.test>'");
    assert.equal(Number(record.alias_id), aliasId);
    assert.equal(record.assignment_locked, true);
    assert.equal((await one('SELECT count(*)::int AS n FROM unmatched_messages')).n, 0);
    await query("DELETE FROM mail_messages WHERE message_id='<orphan@example.test>'");
    await query('DELETE FROM aliases WHERE id<>1');
  });

  await t.test('the public purchase link is opt-in, safely rendered and removable', async () => {
    const root = async () => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/');
      assert.equal(response.status,200);
      assert.match(response.headers.get('cache-control'),/no-store/);
      return response.text();
    };
    const patch = (purchaseUrl, status = 200) => call('admin/system',{poll:15,refresh:60,purchaseUrl},'PATCH',status);
    assert.equal((await call('admin/system')).purchaseUrl,'');
    assert.doesNotMatch(await root(),/id="mail-purchase"/);
    const url = 'https://shop.example.test/a?src=mail&lang=zh#offer';
    await patch(' '+url+' ');
    await patch(undefined);
    assert.equal((await call('admin/system')).purchaseUrl,url);
    const home = await root();
    assert.match(home,/id="mail-purchase"[^>]+href="https:\/\/shop\.example\.test\/a\?src=mail&amp;lang=zh#offer"[^>]+target="_blank" rel="noopener noreferrer"/);
    assert.match(home,/id="mail-purchase" class="btn btn-primary btn-sm"/);
    assert.match(home,/邮箱购买/);
    for (const invalid of ['javascript:alert(1)','data:text/html,abc','//shop.example.test','https://','https://admin:pw@example.test','https://shop.test/a b',true,{},null]) {
      await patch(invalid,400);
    }
    assert.equal((await call('admin/system')).purchaseUrl,url);
    await patch('http://shop.example.test/?sale=1');
    assert.match(await root(),/href="http:\/\/shop\.example\.test\/\?sale=1"/);
    await patch('   ');
    assert.equal((await call('admin/system')).purchaseUrl,'');
    assert.doesNotMatch(await root(),/id="mail-purchase"/);
  });

  await t.test('settings validate bounds and failed release checks are not reported as current', async () => {
    const { isNewer, checkRelease } = require('../src/operations');
    assert.ok(isNewer('1.10.0','1.9.9'));
    assert.equal(isNewer('1.1.1','1.1.1'),false);
    await call('admin/system', { poll:1, refresh:5 }, 'PATCH', 400);
    await call('admin/system', { poll:10, refresh:45 }, 'PATCH');
    assert.equal((await call('admin/system')).refresh, 45);
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ tag_name:'v9.0.0',body:'fixture' }));
    try {
      await checkRelease();
      assert.equal((await one('SELECT release_version FROM system_settings')).release_version, '9.0.0');
      await query("UPDATE system_settings SET checked_at=NULL");
      mock.mock.mockImplementation(async () => { throw new Error('offline'); });
      await checkRelease();
    } finally { mock.mock.restore(); }
    const status = await call('admin/system');
    assert.ok(status.check_error);
    assert.equal(status.available, false);
  });

  const { exportToken } = await call('admin/aliases/export');
  await call('admin/aliases/1/toggle', {});
  await call('admin/aliases/1/regenerate', {});
  assert.equal((await one('SELECT enabled FROM aliases')).enabled, false);
  assert.equal((await call('admin/aliases/export/confirm', { exportToken })).confirmed, 0);
  const latest = await call('admin/aliases/export');
  assert.equal(latest.aliases.length, 1);
  assert.equal((await call('admin/aliases/export/confirm', { exportToken: latest.exportToken })).confirmed, 1);
  await call('admin/aliases/1/toggle', {});
  const scoped = await call('admin/integrations/query', { name:'original', days:10, scope:[1], permissions:['list','body'] },'POST',201);
  const change = { ...alias, address: 'new@example.test' };
  await call('admin/aliases/1', change, 'PATCH', 409);
  await call('admin/aliases/1', { ...change, confirmRebind: true }, 'PATCH');
  assert.equal((await one('SELECT count(*)::int AS n FROM mail_messages WHERE alias_id IS NULL AND assignment_locked')).n, 3);
  assert.equal((await call('query/batch', { tokens: [latest.aliases[0].token] })).results[0].status, 'invalid');
  await query(`INSERT INTO mail_messages(mail_account_id,alias_id,uid,uid_validity,message_id,mail_expires_at)
    VALUES(1,1,100,'test','after-binding',now()+interval '1 day')`);
  assert.equal((await call('v1/query/aliases/1/messages', undefined,'GET',200,scoped.token)).items.length,0);
  await query("UPDATE aliases SET token_expires_at=now()-interval '1 minute'");
  await call('admin/aliases/1/regenerate', {},'POST',404);
  await query("UPDATE mail_messages SET code_expires_at = now() - interval '1 hour'");
  await cleanExpired();
  assert.equal((await one('SELECT count(code_encrypted)::int AS n FROM mail_messages')).n, 0);
  await require('./extensions.cjs')({t,call,query,one,db});
  await require('./query-api.cjs')({t,call,query});
  await t.test('2FA queries never persist or edit a secret unless explicitly saved',async()=>{
    const secret = 'JBSWY3DPEHPK3PXP';
    const stored = () => one('SELECT count(*)::int AS count FROM totp_entries');
    const initial = (await stored()).count;
    for (const save of [undefined,false,'true']) {
      const {totps} = await call('query/totp',{secret,save});
      assert.match(totps[0].code,/^\d{6}$/);
      assert.equal(totps[0].id,undefined);
      assert.ok(!JSON.stringify(totps).includes(secret));
    }
    assert.equal((await stored()).count,initial);
    const {totps:[entry]} = await call('query/totp',{secret,save:true,issuer:'Demo'});
    assert.ok(entry.id);
    assert.equal((await stored()).count,initial+1);
    await call('query/totp',{entries:[{secret,issuer:'Unsaved'}]});
    const result = await query('SELECT issuer FROM totp_entries WHERE id=$1',[entry.id]);
    assert.equal(result.rows[0].issuer,'Demo');
  });

  await t.test('public mailbox date ranges apply with and without keywords, across pages',async()=>{
    const {encrypt} = require('../src/lib');
    const {token,alias} = await call('admin/aliases',{address:'range@example.test',mailAccountId:1},'POST',201);
    await query(`INSERT INTO mail_messages(mail_account_id,alias_id,uid,uid_validity,sender,subject,body_preview,
      body_text_encrypted,received_at,mail_expires_at)
      SELECT 1,$1,age+1,'mail-time','sender@example.test','Letter '||age,'Hello',$2,
        NOW()-age*interval '1 day'-interval '2 hours', NOW()+interval '1 day'
      FROM unnest(ARRAY[0,2,5,8]) AS age`,[alias.id,encrypt('Hello from the archive')]);
    const load = params => call('query',{token,...params});
    for (const [searchDays,count] of [[1,1],[3,2],[7,3],[undefined,4]]) {
      const {mailbox,messages} = await load({searchDays});
      assert.equal(messages.length,count);
      assert.equal(mailbox.totalMessages,count);
      assert.equal('retentionDays' in mailbox,false);
    }
    const firstPage = await load({searchDays:3,limit:1});
    const lastPage = await load({searchDays:3,limit:1,cursor:firstPage.nextCursor});
    assert.equal(lastPage.messages[0].subject,'Letter 2');
    assert.equal(lastPage.nextCursor,null);
    const result = await load({searchDays:3,keyword:'archive',fullText:true});
    assert.deepEqual(result.messages.map(m=>m.subject),['Letter 0','Letter 2']);
    await call('query',{token,searchDays:0},'POST',400);
    await call('query',{token,searchDays:31},'POST',400);
  });
  await require('./key-lifecycle.cjs')({t,call,query});
  await require('./custom-source.cjs')({t,call,query,one});
  await require('./login-entry.cjs')({t,call,query,server});
});
