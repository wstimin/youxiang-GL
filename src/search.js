'use strict';

const { pool, decrypt } = require('./lib');

// Bound both memory and CPU per request. Only the authorized mailbox enters the scan.
async function searchBody(alias, keyword, cursor, limit, days) {
  const rows = [];
  const needle = keyword.toLowerCase();
  let last = cursor;
  for (let page = 0; page < 10; page++) {
    const batch = await pool.query(
      `SELECT m.id,m.sender,m.subject,m.body_preview,m.received_at,m.received_at::text AS cursor_time,m.body_text_encrypted
       FROM mail_messages m JOIN aliases a ON a.id=m.alias_id
       WHERE a.id=$1 AND a.token_digest=$2 AND a.enabled AND (a.token_expires_at IS NULL OR a.token_expires_at>NOW())
         AND m.mail_expires_at>NOW() AND m.received_at >= NOW()-$3::int*interval '1 day'
         AND ($4::timestamptz IS NULL OR (m.received_at,m.id)<($4::timestamptz,$5::bigint))
       ORDER BY m.received_at DESC,m.id DESC LIMIT 10`,
      [alias.id, alias.token_digest, days, last.receivedAt, last.id]);
    for (const { body_text_encrypted, ...row } of batch.rows) {
      last = { receivedAt:row.cursor_time, id:row.id };
      if ([row.sender,row.subject,decrypt(body_text_encrypted)].some(s => s?.toLowerCase().includes(needle))) rows.push(row);
      if (rows.length > limit) return { rows };
    }
    if (batch.rows.length < 10) return { rows };
  }
  return { rows, scannedThrough: { id:last.id, received_at:last.receivedAt } };
}

module.exports = { searchBody };
