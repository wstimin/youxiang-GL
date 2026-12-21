'use strict';

const { graphPage, graphEndpoint } = require('./microsoft');
const { pool, decrypt, audit } = require('./lib');

function configuredEndpoint() {
  try {
    const url = new URL(process.env.MAIL_SOURCE_URL);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch {}
  return null;
}

async function pullPage(endpoint, secret, after, limit = 10) {
  if (endpoint !== configuredEndpoint()) throw new Error('接入地址已变更，请重新授权');
  const url = new URL(endpoint);
  url.searchParams.set('after', String(after));
  url.searchParams.set('limit', String(limit));
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + secret }, redirect: 'error', signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error('上游返回 HTTP ' + response.status);
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new Error('响应过大');
    chunks.push(chunk);
  }
  const { items } = JSON.parse(Buffer.concat(chunks).toString());
  if (!Array.isArray(items) || items.length > limit) throw new Error('无效分页');
  for (const item of items) {
    if (!Number.isSafeInteger(item.uid) || item.uid <= Number(after) || typeof item.raw !== 'string' ||
        !item.raw || !Number.isFinite(Date.parse(item.receivedAt)) || Date.parse(item.receivedAt) > Date.now() + 60000) {
      throw new Error('无效邮件数据');
    }
    after = item.uid;
  }
  return items;
}

async function syncSources(processMessage, maxBytes, days = 7) {
  const { rows } = await pool.query(`SELECT s.* FROM api_sources s JOIN mail_accounts m ON s.account_id=m.id
    WHERE m.enabled AND next_sync<=NOW() AND EXISTS(SELECT 1 FROM api_modules WHERE kind='provider' AND enabled)
    ORDER BY next_sync LIMIT 5`);
  for (const source of rows) {
    const log = { actor: 'api:provider', action: 'sync', target: String(source.id) };
    try {
      const {items,cursor,more} = source.endpoint === graphEndpoint
        ? await graphPage(source,days,maxBytes)
        : {items:await pullPage(source.endpoint,decrypt(source.secret_encrypted),source.last_uid)};
      const path = 'API/' + source.id;
      const folder = await pool.query(`INSERT INTO mail_folders(mail_account_id,path,selectable)
        VALUES($1,$2,FALSE) ON CONFLICT (mail_account_id,path) DO UPDATE SET updated_at=NOW() RETURNING id,path`, [source.account_id, path]);
      const aliases = await pool.query('SELECT id,address,enabled,bound_since FROM aliases WHERE mail_account_id=$1', [source.account_id]);
      for (const item of items) {
        const live = await pool.query("SELECT id FROM api_sources WHERE id=$1 AND EXISTS(SELECT 1 FROM api_modules WHERE kind='provider' AND enabled)", [source.id]);
        if (!live.rowCount) throw new Error('来源已停用');
        const raw = Buffer.from(item.raw, 'base64');
        if (!raw.length) throw new Error('空邮件');
        await processMessage({ id: source.account_id }, folder.rows[0], {
          source: raw.subarray(0, maxBytes), size: item.size || raw.length, internalDate: new Date(item.receivedAt), uid: item.uid
        }, aliases.rows, 'api-' + source.id);
        source.last_uid = item.uid;
      }
      await pool.query(`UPDATE api_sources SET last_uid=$1,last_used_at=NOW(),last_error=NULL,
        graph_cursor=$3,next_sync=CASE WHEN $4 THEN NOW() ELSE NOW()+minutes*interval '1 minute' END
        WHERE id=$2`, [source.last_uid, source.id, cursor || null, Boolean(more)]);
      await audit({ ...log, detail: 'ok' });
    } catch (error) {
      const reason = /^上游返回 HTTP \d+$/.test(error.message) ? error.message : '连接或数据校验失败';
      await pool.query(`UPDATE api_sources SET last_error=$1,next_sync=NOW()+interval '5 minutes' WHERE id=$2`, [reason, source.id]);
      await audit({ ...log, detail: reason });
    }
  }
}

module.exports = { configuredEndpoint, pullPage, syncSources };
