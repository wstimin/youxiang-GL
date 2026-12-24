'use strict';

const {Client} = require('pg');
const {pool, digest} = require('./lib');
const {batchReader} = require('./batch');

// Only a change signal crosses the notification channel. The browser must
// still query with the current key and filters to see any message.
function watchTag(tokenDigest) {
  return digest('code-watch:' + tokenDigest);
}

function createCodeWatch(ClientType = Client) {
  const pending = new Set();
  const recent = new Map();
  const activeTags = batchReader(async hashes => {
    const {rows} = await pool.query(
      `SELECT token_digest FROM aliases WHERE enabled AND token_digest=ANY($1::text[])
         AND (token_expires_at IS NULL OR token_expires_at>NOW())`, [hashes]);
    return rows.map(row => [row.token_digest, watchTag(row.token_digest)]);
  });
  let connected = false;

  function notify(tag) {
    // Cover changes during authorization or while the browser renews a watch.
    recent.delete(tag);
    recent.set(tag, Date.now());
    if (recent.size > 4096) recent.delete(recent.keys().next().value);
    for (const waiter of pending) {
      if (waiter.tags.has(tag)) waiter.wake();
    }
  }

  function listen() {
    const client = new ClientType({connectionString:process.env.DATABASE_URL, connectionTimeoutMillis:5000});
    let stopped = false;
    function reconnect() {
      if (stopped) return;
      stopped = true;
      connected = false;
      for (const waiter of pending) waiter.finish(false);
      client.end().catch(() => {});
      setTimeout(listen, 5000).unref();
    }
    client.on('error', reconnect);
    client.on('end', reconnect);
    client.on('notification', event => notify(event.payload));
    client.connect().then(() => client.query('LISTEN codemail_code'))
      .then(() => { if (!stopped) connected = true; }).catch(reconnect);
  }

  function register(app, normalizeToken, noStore) {
    app.post('/api/query/watch', async (req,res) => {
      noStore(res);
      const tokens = req.body?.tokens;
      if (!Array.isArray(tokens) || !tokens.length || tokens.length > 500) return res.sendStatus(400);
      if (!connected || pending.size >= 1000) return res.sendStatus(503);
      const start = Date.now();
      const after = Number(req.body.after);
      const since = after > start - 30000 && after <= start ? after : start - 1;
      const active = await activeTags(tokens.map(normalizeToken).filter(Boolean).map(digest));
      if (res.destroyed) return;
      if (!active.size) return res.sendStatus(401);
      if (!connected || pending.size >= 1000) return res.sendStatus(503);
      let wakeTimer;
      const waiter = {
        tags:new Set(active.values()),
        wake() {
          if (!wakeTimer) wakeTimer = setTimeout(() => waiter.finish(true), 100);
        },
        finish(changed) {
          cancel();
          res.off('close', cancel);
          if (!res.destroyed) res.json({changed, after:Date.now()});
        }
      };
      function cancel() {
        clearTimeout(timer);
        clearTimeout(wakeTimer);
        pending.delete(waiter);
      }
      const timer = setTimeout(() => waiter.finish(false), 22000);
      res.once('close',cancel);
      pending.add(waiter);
      if ([...waiter.tags].some(tag => recent.get(tag) > since)) waiter.wake();
    });
  }
  return {register,listen};
}

module.exports = {createCodeWatch, watchTag};
