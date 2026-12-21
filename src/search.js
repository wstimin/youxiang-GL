'use strict';

const { pool, decrypt } = require('./lib');

function parsePublicCursor(value) {
  if (!value) return { receivedAt: null, id: null };
  try {
    const decoded = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
    const id = Number(decoded.id);
    if (typeof decoded.receivedAt !== 'string' || !Number.isFinite(Date.parse(decoded.receivedAt)) || !Number.isSafeInteger(id) || id < 1) throw new Error('invalid cursor');
    return { receivedAt: decoded.receivedAt, id };
  } catch (_error) {
    return null;
  }
}

function makePublicCursor(row) {
  return row ? Buffer.from(JSON.stringify({ receivedAt: row.cursor_time || row.received_at, id: row.id })).toString('base64url') : null;
}

// Bound both memory and CPU per request. Only the authorized mailbox enters the scan.
async function searchBody(alias, keyword, cursor, limit, days, sender = '') {
  const rows = [];
  const needle = keyword.toLowerCase();
  let last = cursor;
  for (let page = 0; page < 10; page++) {
    const batch = await pool.query(
      `SELECT m.id,m.sender,m.subject,m.body_preview,m.received_at,m.received_at::text AS cursor_time,m.body_text_encrypted
       FROM mail_messages m JOIN aliases a ON a.id=m.alias_id
       WHERE a.id=$1 AND a.enabled
         AND (a.token_digest=$2 OR a.key_version=$6::int)
         AND ($7='' OR strpos(lower(m.sender),lower($7))>0) AND (a.token_expires_at IS NULL OR a.token_expires_at>NOW())
         AND m.mail_expires_at>NOW() AND m.received_at >= NOW()-$3::int*interval '1 day'
         AND ($4::timestamptz IS NULL OR (m.received_at,m.id)<($4::timestamptz,$5::bigint))
       ORDER BY m.received_at DESC,m.id DESC LIMIT 10`,
      [alias.id, alias.token_digest ?? null, days, last.receivedAt, last.id, alias.key_version ?? null, sender]);
    for (const { body_text_encrypted, ...row } of batch.rows) {
      last = { receivedAt:row.cursor_time, id:row.id };
      if ([row.sender,row.subject,decrypt(body_text_encrypted)].some(s => s?.toLowerCase().includes(needle))) rows.push(row);
      if (rows.length > limit) return { rows };
    }
    if (batch.rows.length < 10) return { rows };
  }
  return { rows, scannedThrough: { id:last.id, received_at:last.receivedAt } };
}

module.exports = { searchBody, parsePublicCursor, makePublicCursor };
