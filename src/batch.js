'use strict';

const {pool, digest} = require('./lib');

// Only join work before dispatch. A later request must see a new authorization
// and message snapshot, even if an older database call is still in flight.
function collect(execute, maxItems) {
  const groups = new Map();

  async function flush(key, group) {
    clearTimeout(group.timer);
    groups.delete(key);
    try {
      if (pool.waitingCount >= 128) throw Object.assign(new Error('Busy'), {code:'BATCH_BUSY'});
      const result = await execute(group.items, ...group.options);
      group.resolve(result);
    } catch (error) {
      group.reject(error);
    }
  }

  return (items, ...options) => {
    const key = JSON.stringify(options);
    let group = groups.get(key);
    if (group && group.items.length + items.length > maxItems) {
      flush(key, group);
      group = null;
    }
    if (!group) {
      group = {items:[], options};
      group.promise = new Promise((resolve,reject) => {
        group.resolve = resolve;
        group.reject = reject;
      });
      groups.set(key, group);
      group.timer = setTimeout(() => flush(key, group), 8);
    }
    group.items.push(...items);
    return group.promise;
  };
}

function batchReader(read) {
  const dispatch = collect(async (hashes, ...options) => {
    const unique = [...new Set(hashes)];
    const rows = new Map();
    // Cap each SQL read even for unrelated users sharing a filter.
    for (let i = 0; i < unique.length; i += 200) {
      const part = await read(unique.slice(i,i+200), ...options);
      for (const [hash, value] of part) rows.set(hash,value);
    }
    return rows;
  }, 4000);
  return async (hashes, ...options) => {
    const keys = [...new Set(hashes.filter(Boolean))];
    if (!keys.length) return new Map();
    const rows = await dispatch(keys, ...options);
    return new Map(keys.filter(key => rows.has(key)).map(key => [key, rows.get(key)]));
  };
}

// Keep one audit record per request while sharing the commit.
const write = collect(rows => pool.query(
  `INSERT INTO audit_logs(actor,action,ip_digest,detail,target)
   SELECT 'public', action, ip, detail, '' FROM unnest($1::text[], $2::text[], $3::text[]) AS items(action, ip, detail)`,
  [rows.map(r => r.action),rows.map(r => r.ip),rows.map(r => r.detail)]
), 128);

function auditBatch({action, ip, detail}) {
  return write([{action,ip:ip ? digest(ip) : null,detail}]);
}

module.exports = {batchReader, auditBatch};
