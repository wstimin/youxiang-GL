'use strict';

const {Client} = require('pg');
const {pool, digest} = require('./lib');

// Only a change signal crosses the notification channel. The browser must
// still query with the current key and filters to see any message.
function watchTag(tokenDigest) {
  return digest('code-watch:' + tokenDigest);
}

function createCodeWatch(ClientType = Client) {
  const pending = new Set();
  let connected = false;

  function notify(tag) {
    for (const waiter of pending) {
      if (waiter.tags.has(tag)) waiter.finish(true);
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
      if (!connected || pending.size >= 500) return res.sendStatus(503);
      const hashes = [...new Set(tokens.map(normalizeToken).filter(Boolean).map(digest))];
      const {rows} = await pool.query(
        `SELECT token_digest FROM aliases WHERE enabled AND token_digest=ANY($1::text[])
           AND (token_expires_at IS NULL OR token_expires_at>NOW())`, [hashes]);
      if (res.destroyed) return;
      if (!rows.length) return res.sendStatus(401);
      if (!connected || pending.size >= 500) return res.sendStatus(503);
      const waiter = {
        tags:new Set(rows.map(row => watchTag(row.token_digest))),
        finish(changed) {
          cancel();
          res.off('close', cancel);
          if (!res.destroyed) res.json({changed});
        }
      };
      function cancel() {
        clearTimeout(timer);
        pending.delete(waiter);
      }
      const timer = setTimeout(() => waiter.finish(false), 22000);
      res.once('close',cancel);
      pending.add(waiter);
    });
  }
  return {register,listen};
}

module.exports = {createCodeWatch, watchTag};
