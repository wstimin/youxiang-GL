'use strict';

const { randomToken, digest, encrypt } = require('./lib');

const mailProviders = Object.freeze({
  icloud: { host: 'imap.mail.me.com', port: 993, secure: true },
  gmail: { host: 'imap.gmail.com', port: 993, secure: true },
  outlook: { host: 'outlook.office365.com', port: 993, secure: true }
});

async function createAlias(db, accountId, address, label, { expiresDays = null, startNow = false } = {}) {
  const token = 'cv_' + randomToken(24);
  const result = await db.query(
    `INSERT INTO aliases(mail_account_id, address, label, token_digest, token_encrypted, token_hint, token_expires_at, bound_since)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() + $7::int * INTERVAL '1 day', CASE WHEN $8 THEN NOW() END)
     ON CONFLICT (address) DO NOTHING RETURNING id, address`,
    [accountId, address, label, digest(token), encrypt(token), token.slice(-6), expiresDays, startNow]
  );
  if (!result.rowCount) return null;
  return { alias: result.rows[0], token };
}

module.exports = { mailProviders, createAlias };
