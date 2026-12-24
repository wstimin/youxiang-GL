'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {createCodeDisplay} = require('../public/code-display');

test('display deadlines are per message and mode and survive refresh without saving mail', () => {
  let time = 0, saved;
  const storage = {getItem:() => saved, setItem:(_,value) => { saved = value; }};
  const message = {id:'42',code:'981427',sender:'private@example.test',expiresAt:new Date(600000).toISOString()};
  let display = createCodeDisplay(storage, () => time);
  assert.equal(display([message],'single')[0].displayUntil,60000);
  time = 10000;
  assert.equal(display([message],'batch')[0].displayUntil,310000);
  assert.deepEqual(JSON.parse(saved),[['single:42',60000,600000],['batch:42',310000,600000]]);
  time = 60000;
  display = createCodeDisplay(storage, () => time);
  assert.equal(display([message],'single')[0],null);
  assert.equal(display([{...message,id:'43'}],'single')[0].displayUntil,120000);
  assert.equal(display([message],'batch')[0].displayUntil,310000);
  time = 310000;
  const rows = display([message,null,{...message,id:44}],'batch');
  assert.deepEqual(rows.slice(0,2),[null,null]);
  assert.equal(rows[2].displayUntil,600000);
  time = 600000;
  assert.deepEqual(display([message,rows[2]],'batch'),[null,null]);
  assert.deepEqual(JSON.parse(saved),[]);
});

test('blocked storage keeps the original deadline in memory', () => {
  let time = 0;
  const blocked = () => { throw new Error('disabled'); };
  const display = createCodeDisplay({getItem:blocked,setItem:blocked}, () => time);
  const messages = [{id:5,code:'456123',expiresAt:new Date(90000).toISOString()}];
  assert.equal(display(messages,'single')[0].displayUntil,60000);
  time = 60001;
  assert.deepEqual(display(messages,'single'),[null]);
});

test('watch only wakes matching active subscriptions and returns no mail data', async t => {
  for (const name of ['MASTER_KEY_HEX','TOKEN_PEPPER_HEX']) {
    process.env[name] = require('node:crypto').randomBytes(32).toString('hex');
  }
  const {pool,digest} = require('../src/lib');
  const {createCodeWatch,watchTag} = require('../src/code-watch');
  let client, handler;
  class Connection extends EventEmitter {
    async connect() { client = this; }
    async query(sql) { assert.equal(sql,'LISTEN codemail_code'); }
  }
  const watch = createCodeWatch(Connection);
  watch.register({post:(_,fn) => { handler = fn; }}, String, () => {});
  const subscribe = async (token,after) => {
    const res = new EventEmitter();
    res.json = res.sendStatus = value => { res.value = value; };
    await handler({body:{tokens:[token],after}},res);
    return res;
  };
  assert.equal((await subscribe('active')).value,503);
  watch.listen();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.method(pool,'query',async (_, [keys]) => ({
    rows:keys.includes(digest('active')) ? [{token_digest:digest('active')}] : []
  }));
  assert.equal((await subscribe('expired')).value,401);
  const closed = await subscribe('active');
  closed.emit('close');
  const current = await subscribe('active');
  client.emit('notification',{payload:watchTag(digest('other'))});
  assert.equal(current.value,undefined);
  client.emit('notification',{payload:watchTag(digest('active'))});
  assert.equal(closed.value,undefined);
  await new Promise(resolve => setTimeout(resolve,130));
  assert.deepEqual(Object.keys(current.value).sort(),['after','changed']);
  assert.equal(current.value.changed,true);
  await new Promise(resolve => setTimeout(resolve,5));
  client.emit('notification',{payload:watchTag(digest('active'))});
  const renewed = await subscribe('active', current.value.after);
  await new Promise(resolve => setTimeout(resolve,130));
  assert.equal(renewed.value.changed,true);
  assert.equal(current.listenerCount('close'),0);
});
