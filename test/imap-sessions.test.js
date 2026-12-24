'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {createServer} = require('node:net');
const {once} = require('node:events');
const {randomBytes} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');
const {PGlite} = require('@electric-sql/pglite');
const {ImapSessions} = require('../src/imap-sessions');

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('IMAP fixture timed out');
    await delay(10);
  }
}

// Use the real ImapFlow client against an isolated, in-memory test mailbox.
async function mailbox(t) {
  const box = {mode:'idle', logins:0, logouts:0, idles:0, count:0, archive:0};
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const write = line => socket.write(line+'\r\n');
    const caps = 'IMAP4rev1' + (box.mode === 'poll' ? '' : ' IDLE');
    write('* OK [CAPABILITY '+caps+'] ready');
    let pending = '', idleTag, inbox;
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      pending += chunk;
      const lines = pending.split('\r\n');
      pending = lines.pop();
      for (const line of lines) {
        const [tag,command,arg,range] = line.split(' ');
        if (tag === 'DONE') {
          write(idleTag+' OK done');
          box.idling = null;
          continue;
        }
        switch (command) {
          case 'CAPABILITY': write('* CAPABILITY '+caps); break;
          case 'LOGIN': box.logins++; break;
          case 'LIST':
            write('* LIST () "/" "INBOX"');
            write('* LIST () "/" "Archive"');
            break;
          case 'SELECT': {
            inbox = arg.replaceAll('"','') === 'INBOX';
            const count = inbox ? box.count : box.archive;
            write('* '+count+' EXISTS');
            write('* OK [UIDVALIDITY 1] valid');
            write('* OK [UIDNEXT '+(count+1)+'] next');
            break;
          }
          case 'UID':
            if (arg === 'SEARCH' && range === 'UID') {
              box.uidChecks++;
              write('* SEARCH 1 2');
            } else if (arg === 'SEARCH') write('* SEARCH');
            else if (arg === 'FETCH') {
              const [first,last=first] = range.split(':').map(Number);
              for (let uid=first; uid<=last; uid++) {
                if (inbox && uid === box.omitOnce) {
                  box.omitOnce = null;
                  continue;
                }
                const key = (inbox ? 'inbox' : 'archive')+uid;
                const source = 'From: a@example.test\r\nTo: b@example.test\r\nSubject: '+key+
                  '\r\nMessage-ID: <'+key+'@example.test>\r\n\r\nHello';
                write('* '+uid+' FETCH (UID '+uid+' RFC822.SIZE '+source.length+' BODY[] {'+source.length+'}\r\n'+source+')');
              }
            }
            break;
          case 'IDLE':
            box.idles++;
            if (box.mode === 'reject') { write(tag+' BAD unsupported'); continue; }
            idleTag = tag;
            box.idling = socket;
            write('+ waiting');
            continue;
          case 'LOGOUT':
            box.logouts++;
            write('* BYE logout');
            break;
        }
        write(tag+' OK completed');
      }
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  box.port = server.address().port;
  return box;
}

test('IMAP IDLE reuses the socket, catches up after disconnect, and falls back to polling', {timeout:35000}, async t => {
  for (const key of ['MASTER_KEY_HEX','TOKEN_PEPPER_HEX']) process.env[key] = randomBytes(32).toString('hex');
  const {pool,initDatabase,encrypt} = require('../src/lib');
  const {processAccountQueue} = require('../src/worker');
  const db = new PGlite();
  t.after(() => db.close());
  const query = pool.query = async (sql,args) => {
    if (!args && sql.includes(';')) return db.exec(sql);
    const result = await db.query(sql,args);
    return {rows:result.rows,rowCount:result.rows.length || result.affectedRows};
  };
  pool.connect = async () => ({query,release() {}});
  await initDatabase();
  const box = await mailbox(t);
  const sessions = new ImapSessions();
  t.after(() => sessions.close());
  const sync = ids => processAccountQueue(15,ids,sessions);
  const count = async () => (await query('SELECT COUNT(*)::int AS n FROM mail_messages')).rows[0].n;
  const manual = async () => {
    await query('UPDATE mail_accounts SET sync_requested_at=NOW()');
    await sync();
  };
  await query("INSERT INTO mail_accounts(email,host,port,secure,app_password_encrypted) VALUES ('b@example.test','127.0.0.1',$1,false,$2)",[box.port,encrypt('fixture')]);
  await sync();
  await until(() => box.idles === 1);
  assert.equal(box.logins,1);
  const wake = sessions.wait(5000);
  box.count = 2;
  box.uidChecks = 0;
  box.omitOnce = 1;
  box.idling.write('* 1 EXISTS\r\n* 2 EXISTS\r\n');
  await wake;
  const ids = sessions.ready();
  assert.equal(ids.length,1);
  await sync(ids);
  await until(() => box.idles === 2);
  assert.equal(box.uidChecks,1);
  assert.equal(await count(),2);
  box.archive++;
  await manual();
  await until(() => box.idles === 3);
  assert.equal(await count(),3);
  assert.equal(box.logins,1);
  assert.equal(box.logouts,0);
  box.idling.destroy();
  box.count++;
  await until(() => sessions.reconnecting(ids[0]));
  assert.equal(sessions.waitingForRetry(ids[0]),true);
  await query("UPDATE mail_accounts SET last_synced_at=NOW()-interval '1 hour'");
  await sync();
  assert.equal(box.logins,1);
  while (sessions.waitingForRetry(ids[0])) await sessions.wait(4000);
  const retry = sessions.ready();
  assert.deepEqual(retry,ids);
  await sync(retry);
  await until(() => box.idles === 4);
  assert.equal(box.logins,2);
  assert.equal(await count(),4);
  await query('UPDATE mail_accounts SET app_password_encrypted=$1, sync_requested_at=NOW()',[encrypt('replacement')]);
  await sync();
  await until(() => box.idles === 5);
  assert.equal(box.logins,3);
  box.idling.write('* 4 EXISTS\r\n');
  await sessions.wait(1500);
  const pending = sessions.ready();
  assert.deepEqual(pending,ids);
  await query('UPDATE mail_accounts SET enabled=false');
  await sync(pending);
  assert.deepEqual(sessions.tracked(),[]);
  box.mode = 'poll';
  await query('UPDATE mail_accounts SET enabled=true');
  await manual();
  await manual();
  assert.equal(box.logins,5);
  assert.equal(box.logouts,2);
  assert.equal(box.idles,5);
  box.mode = 'reject';
  await manual();
  await until(() => box.idles === 6 && !sessions.connections.size);
  await manual();
  assert.equal(box.idles,6);
  assert.equal(box.logouts,3);
  assert.equal(await count(),4);
});

test('repeated drops back off, and a deliberate close never schedules a reconnect', () => {
  const sessions = new ImapSessions();
  assert.deepEqual(Array.from({length:7}, () => sessions.failed(1,true)),[2,4,8,16,32,60,60]);
  sessions.request(1,60000);
  sessions.forget(1);
  assert.deepEqual(sessions.tracked(),[]);
  assert.equal(sessions.failed(1,false),300);
  assert.equal(sessions.reconnecting(1),false);
  assert.equal(sessions.failed(1,true),2);
});
