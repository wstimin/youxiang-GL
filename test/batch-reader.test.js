'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {randomBytes} = require('node:crypto');
for (const name of ['MASTER_KEY_HEX','TOKEN_PEPPER_HEX']) process.env[name] = randomBytes(32).toString('hex');
const {batchReader} = require('../src/batch');

test('only overlapping requests with identical filters share a read, never another user’s rows', async () => {
  const calls = [];
  let enabled = true;
  const read = batchReader(async (keys, filter) => {
    calls.push(keys);
    return keys.filter(key => enabled && key !== 'revoked').map(key => [key,filter]);
  });
  const [a,b,c] = await Promise.all([
    read(['a','a','b',null],'first'), read(['b','c','revoked'],'first'), read(['c'],'second')
  ]);
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],['a','b','c','revoked']);
  assert.deepEqual([...a.keys()],['a','b']);
  assert.deepEqual([...b],[['b','first'],['c','first']]);
  assert.deepEqual([...c],[['c','second']]);
  enabled = false;
  assert.equal((await read(['a'],'first')).size,0);
  assert.equal(calls.length,3);
});

test('requests arriving after dispatch cannot reuse stale or failed results', async () => {
  let release, started;
  const dispatched = new Promise(resolve => { started = resolve; });
  let calls = 0;
  const read = batchReader(async () => {
    if (++calls === 1) {
      started();
      return new Promise(resolve => { release = resolve; });
    }
    if (calls === 3) throw new Error('temporary failure');
    return [['a','current']];
  });
  const pending = read(['a']);
  await dispatched;
  assert.equal((await read(['a'])).get('a'),'current');
  release([['a','old']]);
  assert.equal((await pending).get('a'),'old');
  await assert.rejects(read(['a']), /temporary failure/);
  assert.equal((await read(['a'])).get('a'),'current');
});
