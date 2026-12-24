'use strict';

const crypto = require('node:crypto');
const { ImapFlow } = require('imapflow');
const { ImapSessions } = require('./imap-sessions');
const { compareFolder, processReconciliation } = require('./reconciliation');
const { accessFor } = require('./microsoft');
const { mailProviders } = require('./mailboxes');
const { syncSources } = require('./sources');
const { simpleParser } = require('mailparser');
const { pool, initDatabase, defaultMailRetentionDays, decrypt, encrypt, cleanExpired, updateRuntimeStatus, transaction, audit } = require('./lib');
const { extractBodyText, extractCode, recipientAddresses, findAlias } = require('./extract');

const { settings, checkRelease } = require('./operations');
const { watchTag } = require('./code-watch');
const codeTtlMinutes = Math.max(1, Math.min(60, Number(process.env.CODE_TTL_MINUTES || 10)));
const maxMessageBytes = Math.max(64 * 1024, Number(process.env.MAX_MESSAGE_BYTES || 1024 * 1024));
let mailRetentionDays = defaultMailRetentionDays();
const maxBodyChars = Math.max(1000, Math.min(500000, Number(process.env.MAX_BODY_CHARS || 200000)));
const globalConcurrency = Math.max(1, Math.min(10, Number(process.env.MAIL_WORKER_CONCURRENCY || 5)));
const providerConcurrency = Object.freeze({
  icloud: Math.max(1, Math.min(5, Number(process.env.ICLOUD_CONCURRENCY || 2))),
  gmail: Math.max(1, Math.min(5, Number(process.env.GMAIL_CONCURRENCY || 3))),
  outlook: Math.max(1, Math.min(5, Number(process.env.OUTLOOK_CONCURRENCY || 3)))
});
const retryMinutes = [1, 5, 15, 30];

const imapSessions = new ImapSessions();

function senderText(parsed) {
  return parsed.from?.text || parsed.sender?.text || '';
}

function headerText(source) {
  const raw = source.toString('utf8');
  const splitAt = raw.search(/\r?\n\r?\n/);
  return (splitAt >= 0 ? raw.slice(0, splitAt) : raw).slice(0, 100000);
}

function classifyError(error) {
  const value = String(error?.message || error || '未知错误');
  if (error?.authenticationFailed || /AUTHENTICATIONFAILED|authentication failed|invalid credentials|login failed/i.test(value)) {
    return { status: 'login_failed', reason: '邮箱登录失败，请检查邮箱地址和应用专用密码' };
  }
  if (/ETIMEDOUT|CONNECT_TIMEOUT|failed to establish connection in required time|timed out/i.test(value)) {
    return { status: 'timeout', reason: '连接邮箱服务器超时' };
  }
  return { status: 'failed', reason: value.slice(0, 500) };
}

async function runScheduled(items, handler) {
  const queue = [...items];
  const activeByProvider = new Map();
  const running = new Set();

  const startAvailable = () => {
    for (let index = 0; index < queue.length && running.size < globalConcurrency;) {
      const item = queue[index];
      const provider = item.provider || 'icloud';
      const active = activeByProvider.get(provider) || 0;
      const limit = providerConcurrency[provider] || globalConcurrency;
      if (active >= limit) {
        index += 1;
        continue;
      }
      queue.splice(index, 1);
      activeByProvider.set(provider, active + 1);
      const task = Promise.resolve(handler(item)).finally(() => {
        running.delete(task);
        activeByProvider.set(provider, Math.max(0, (activeByProvider.get(provider) || 1) - 1));
      });
      running.add(task);
    }
  };

  while (queue.length || running.size) {
    startAvailable();
    if (running.size) await Promise.race(running);
  }
}

function mergeMailboxPaths(tableName) {
  return `ARRAY(
    SELECT DISTINCT paths.mailbox_path
    FROM unnest(${tableName}.mailbox_paths || EXCLUDED.mailbox_paths) AS paths(mailbox_path)
    ORDER BY paths.mailbox_path
  )`;
}

async function processMessage(account, folder, message, aliases, uidValidity) {
  const mapped=message.mapped;
  if (!mapped && !message.source?.length) throw new Error('邮件内容未返回，将重试');
  const parsed = mapped ? {
    messageId:'custom:'+uidValidity+':'+mapped.hash, from:{text:mapped.from},
    subject:mapped.subject, text:mapped.body
  } : await simpleParser(message.source, {
    skipHtmlToText: true,
    skipTextToHtml: true,
    maxHtmlLengthToParse: 200000
  });
  const addresses = mapped ? new Set([mapped.to]) : recipientAddresses(headerText(message.source));
  const candidate = findAlias(addresses, aliases);
  const messageKey = String(parsed.messageId || `source:${crypto.createHash('sha256').update(message.source).digest('hex')}`);
  const receivedAt = message.internalDate || parsed.date || new Date();
  const alias = candidate?.bound_since && receivedAt < candidate.bound_since ? null : candidate;
  const sender = senderText(parsed).slice(0, 500);
  const recipients = [...addresses].join(', ').slice(0, 2000);
  const subject = String(parsed.subject || '').slice(0, 500);
  const text = extractBodyText(parsed.text, parsed.html);
  const truncated = (mapped ? message.truncated : message.size > message.source.length) || text.length > maxBodyChars;
  const bodyText = text.slice(0, maxBodyChars);
  const expiresAt = new Date(receivedAt.getTime() + codeTtlMinutes * 60 * 1000);

  const extracted = expiresAt <= new Date() ? null : mapped?.code ? {code:mapped.code,confidence:100} : extractCode(subject, bodyText, '');

  return transaction(async db => {
    // A settings change must either include this insert or finish before we read
    // the new deadline. The polling cycle's cached days only size the backfill.
    const {rows:[policy]} = await db.query(
      'SELECT COALESCE(retention_days, $1::int) AS days FROM system_settings FOR SHARE',
      [defaultMailRetentionDays()]
    );
    const mailExpiresAt = new Date(receivedAt.getTime() + policy.days * 86400000);
    if (mailExpiresAt <= new Date()) return;
    let notifyTag;
    if (alias) {
      const live = await db.query(
        `SELECT id, token_digest, (token_expires_at IS NULL OR token_expires_at>NOW()) AS active
         FROM aliases WHERE id=$1 AND mail_account_id=$2 AND address=$3 AND enabled
         AND (bound_since IS NULL OR bound_since <= $4) FOR SHARE`, [alias.id, account.id, alias.address, receivedAt]);
      if (!live.rowCount) throw new Error('收件地址已变更，将重新同步');
      if (extracted && live.rows[0].active) notifyTag = watchTag(live.rows[0].token_digest);
    }
    const storedMessage = await db.query(
      `INSERT INTO mail_messages(
         mail_account_id, alias_id, uid, uid_validity, message_id, mailbox_paths, sender,
         recipients_encrypted, subject, body_preview, body_text_encrypted,
         code_encrypted, code_masked, confidence, code_expires_at, received_at, mail_expires_at, truncated
       ) VALUES ($1, $2, $3, $4, $5, ARRAY[$6]::TEXT[], $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       ON CONFLICT (mail_account_id, message_id) WHERE message_id <> '' DO UPDATE SET
         alias_id = CASE WHEN mail_messages.assignment_locked THEN mail_messages.alias_id
           WHEN mail_messages.alias_id IS DISTINCT FROM EXCLUDED.alias_id THEN NULL
           ELSE EXCLUDED.alias_id END,
         mailbox_paths = ${mergeMailboxPaths('mail_messages')},
         synced_at = NOW()
       RETURNING id, alias_id, assignment_locked, (xmax=0) AS inserted`,
      [
        account.id, alias?.id || null, Number(message.uid), uidValidity, messageKey,
        folder.path, sender, recipients ? encrypt(recipients) : null, subject, bodyText.slice(0, 320),
        bodyText ? encrypt(bodyText) : null, extracted ? encrypt(extracted.code) : null,
        extracted ? `${'*'.repeat(Math.max(0, extracted.code.length - 2))}${extracted.code.slice(-2)}` : null,
        extracted?.confidence || 0, extracted ? expiresAt : null, receivedAt, mailExpiresAt, truncated
      ]
    );
    await db.query(
      `INSERT INTO mail_message_locations(mail_message_id, mail_folder_id, uid, uid_validity)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (mail_folder_id, uid_validity, uid) DO UPDATE SET
         mail_message_id = EXCLUDED.mail_message_id, updated_at = NOW()`,
      [storedMessage.rows[0].id, folder.id, Number(message.uid), uidValidity]
    );

    const stored = storedMessage.rows[0];
    if (stored.inserted && notifyTag) {
      await db.query("SELECT pg_notify('codemail_code', $1)", [notifyTag]);
    }
    if (stored.inserted && account.reconciliation) {
      await db.query('INSERT INTO reconciliation_items(batch_id,message_id,alias_id) VALUES($1,$2,$3)',
        [account.reconciliation.id,stored.id,stored.alias_id]);
    }
    if (stored.alias_id || stored.assignment_locked) {
      await db.query('DELETE FROM unmatched_messages WHERE mail_account_id = $1 AND message_key = $2', [account.id, messageKey]);
      return stored;
    }
    await db.query(
      `INSERT INTO unmatched_messages(mail_account_id, message_key, sender, subject, mailbox_paths, received_at)
       VALUES ($1, $2, $3, $4, ARRAY[$5]::TEXT[], $6)
       ON CONFLICT (mail_account_id, message_key) DO UPDATE SET
         mailbox_paths = ${mergeMailboxPaths('unmatched_messages')}`,
      [account.id, messageKey, sender, subject, folder.path, receivedAt]
    );
    return stored;
  });
}

function hasMailboxFlag(folder, flag) {
  if (folder.flags instanceof Set) return folder.flags.has(flag);
  return Array.isArray(folder.flags) && folder.flags.includes(flag);
}

function selectableFolders(list) {
  return list.filter((folder) => folder.path
    && !hasMailboxFlag(folder, '\\Noselect')
    && !hasMailboxFlag(folder, '\\NonExistent'))
    .sort((left, right) => {
      if (left.path.toUpperCase() === 'INBOX') return -1;
      if (right.path.toUpperCase() === 'INBOX') return 1;
      return left.path.localeCompare(right.path);
    });
}

class IncompleteFetchError extends Error {}

// IMAP permits gaps between UIDs. Only retry IDs still present on the server,
// and never advance the folder cursor past a message that is still missing.
async function fetchRange(client, range, save) {
  const selected = Array.isArray(range) ? new Set(range.map(Number)) : null;
  const [start,end] = selected ? [] : range.split(':').map(Number);
  const expected = selected ? selected.size : end - start + 1;
  const inRange = uid => selected ? selected.has(uid) : uid >= start && uid <= end;
  const seen = new Set();
  async function receive(uids) {
    for await (const message of client.fetch(uids, {
      uid: true, size: true, internalDate: true,
      source: { start: 0, maxLength: maxMessageBytes }
    }, { uid: true })) {
      const uid = Number(message.uid);
      if (!Number.isSafeInteger(uid) || !inRange(uid) || seen.has(uid) || !message.source?.length) continue;
      await save(message);
      seen.add(uid);
    }
  }
  await receive(range);
  if (seen.size === expected) return;
  const live = await client.search({uid:selected ? range.join(',') : range}, {uid:true});
  if (!Array.isArray(live)) throw new IncompleteFetchError('无法核对邮件列表，将重试');
  const missing = live.map(Number).filter(uid => inRange(uid) && !seen.has(uid));
  for (let i=0; i<missing.length; i+=100) await receive(missing.slice(i,i+100));
  if (missing.some(uid => !seen.has(uid))) throw new IncompleteFetchError('邮件内容未返回，将重试');
}

async function syncFolder(client, account, listedFolder, aliases) {
  const folderResult = await pool.query(
    `INSERT INTO mail_folders(mail_account_id, path, special_use, selectable, updated_at)
     VALUES ($1, $2, $3, TRUE, NOW())
     ON CONFLICT (mail_account_id, path) DO UPDATE SET
       special_use = EXCLUDED.special_use, selectable = TRUE, updated_at = NOW()
     RETURNING *`,
    [account.id, listedFolder.path, listedFolder.specialUse || '']
  );
  const folder = folderResult.rows[0];
  const lock = await client.getMailboxLock(folder.path);
  try {
    const uidValidity = String(client.mailbox.uidValidity || '');
    if (!uidValidity) throw new Error('文件夹缺少 UIDVALIDITY');
    if (account.reconciliation) {
      return await compareFolder(client,account,folder,uidValidity,aliases,processMessage,maxMessageBytes);
    }
    if (folder.uid_validity && folder.uid_validity !== uidValidity) {
      folder.last_uid = 0;
      folder.history_synced_at = null;
      await pool.query(
        `UPDATE mail_folders SET last_uid = 0, uid_validity = $1,
         history_synced_at = NULL, updated_at = NOW() WHERE id = $2`,
        [uidValidity, folder.id]
      );
    } else if (!folder.uid_validity) {
      await pool.query('UPDATE mail_folders SET uid_validity = $1, updated_at = NOW() WHERE id = $2', [uidValidity, folder.id]);
    }

    const uidNext = Number(client.mailbox.uidNext);
    if (!Number.isSafeInteger(uidNext) || uidNext < 1) throw new Error('邮件夹未提供有效的 UID 进度');
    // A synced empty folder has last_uid=0. Its next message starts at UID 1.
    const firstUid = folder.history_synced_at ? Number(folder.last_uid) + 1 : uidNext;
    const ranges = [];
    if (firstUid < uidNext) ranges.push(`${firstUid}:${uidNext - 1}`);
    if (!folder.history_synced_at || account.backfill_days) {
      const days = !folder.history_synced_at ? mailRetentionDays : account.backfill_days;
      const since = new Date(Date.now() - days * 86400000);
      const recentUids = await client.search({ since }, { uid: true });
      if (!Array.isArray(recentUids)) throw new Error('邮件夹搜索失败，将重试');
      const history = recentUids.filter(uid => uid < firstUid);
      for (let i = 0; i < history.length; i += 100) ranges.push(history.slice(i, i + 100));
    }
    for (const range of ranges) {
      await fetchRange(client, range, message => processMessage(account, folder, message, aliases, uidValidity));
    }
    const highestUid = Math.max(Number(folder.last_uid || 0), uidNext - 1);
    await pool.query(
      `UPDATE mail_folders SET last_uid = $1, uid_validity = $2,
       history_synced_at = COALESCE(history_synced_at, NOW()),
       last_synced_at = NOW(), updated_at = NOW() WHERE id = $3`,
      [highestUid, uidValidity, folder.id]
    );
  } finally {
    lock.release();
  }
}

async function completeSync(account, folderCount) {
  await pool.query(
    `UPDATE mail_accounts SET body_sync_completed_at = COALESCE(body_sync_completed_at, NOW()),
     first_sync_completed = TRUE, status = 'connected', verification_status = 'verified',
     sync_status = 'completed', failure_count = 0, last_error = NULL,
     last_synced_at = NOW(), next_retry_at = NULL,
     backfill_days = CASE WHEN date_trunc('milliseconds', sync_requested_at) IS NOT DISTINCT FROM $2::timestamptz THEN NULL ELSE backfill_days END,
     sync_requested_at = CASE WHEN date_trunc('milliseconds', sync_requested_at) IS NOT DISTINCT FROM $2::timestamptz THEN NULL ELSE sync_requested_at END,
     sync_locked_at = NULL, updated_at = NOW() WHERE id = $1`,
    [account.id, account.sync_requested_at]
  );
  if (account.sync_requested_at || account.failure_count || !account.first_sync_completed) {
    await audit({ actor:'worker', action:'mail_sync_completed', target:String(account.id),
      detail: '已处理文件夹 ' + folderCount }).catch(console.error);
  }
}

async function syncAccount(account, sessions = imapSessions, notification = false) {
  const id = account.id;
  const session = !account.reconciliation && sessions.take(account);
  let client = session?.client;
  const reused = Boolean(client);
  const inboxOnly = notification && reused && !account.sync_requested_at && !account.backfill_days;
  let retained = false;
  let watchdog;
  try {
    if (!account.reconciliation) await pool.query(
      `UPDATE mail_accounts SET last_checked_at=NOW(), sync_locked_at=NOW(), sync_status=$2,
       status=$3, updated_at=NOW() WHERE id=$1`,
      [id, reused ? 'syncing' : 'connecting', reused ? 'connected' : 'connecting']);
    if (!client) {
      const auth = account.oauth_refresh
        ? {user:account.email, accessToken:await accessFor(account,'imap')}
        : {user:account.email, pass:decrypt(account.app_password_encrypted)};
      client = new ImapFlow({
        host: account.host, port: account.port, secure: account.secure, auth,
        logger: false, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 60000,
        disableAutoIdle: true, maxIdleTime: 45000
      });
      client.on('error', () => client.close());
      await client.connect();
    } else {
      // A broken socket can stall the DONE handshake before normal command timeouts start.
      watchdog = setTimeout(() => client.close(), 60000);
    }
    const folders = inboxOnly ? [session.inbox] : selectableFolders(await client.list());
    if (!folders.length) throw new Error('未找到可读取的邮件夹');
    if (!inboxOnly) clearTimeout(watchdog);
    const inbox = folders.find(folder => folder.path.toUpperCase() === 'INBOX');
    const persistent = !account.reconciliation && inbox && (reused || sessions.attach(account, client, inbox));
    if (reused && !inbox) throw new Error('收件箱不可用，将重新检查邮件夹');
    if (persistent && folders.length > 1) {
      // Finish with a fresh INBOX selection to include mail received while scanning other folders.
      folders.push(folders.splice(folders.indexOf(inbox),1)[0]);
    }
    if (!account.reconciliation && !inboxOnly) {
      await pool.query('UPDATE mail_folders SET selectable = FALSE, updated_at = NOW() WHERE mail_account_id = $1', [id]);
      if (!reused) await pool.query("UPDATE mail_accounts SET sync_status = 'syncing', status = 'syncing' WHERE id = $1", [id]);
    }
    const aliasResult = await pool.query(
      'SELECT id, address, enabled, bound_since FROM aliases WHERE mail_account_id = $1', [id]
    );
    const errors = [];
    let incomplete = false;
    for (const folder of folders) {
      try {
        // EXISTS changes the count, but not necessarily UIDNEXT. The lock alone reuses cached state.
        if (reused && client.mailbox?.path === folder.path) await client.mailboxOpen(folder.path);
        clearTimeout(watchdog);
        await syncFolder(client, account, folder, aliasResult.rows);
      } catch (error) {
        if (account.reconciliation || !client.usable) throw error;
        if (error instanceof IncompleteFetchError) incomplete = true;
        errors.push(`${folder.path}: ${error.message}`);
      }
    }
    if (account.reconciliation) return;
    if (incomplete) throw new IncompleteFetchError(errors.join(' / '));
    if (errors.length) throw new Error(errors.join(' / '));
    if (inboxOnly) {
      // The periodic full scan must still run even under continuous INBOX traffic.
      await pool.query("UPDATE mail_accounts SET sync_status='completed', sync_locked_at=NULL, updated_at=NOW() WHERE id=$1", [id]);
    } else {
      await completeSync(account, folders.length);
    }
    if (persistent) {
      if (!client.usable) throw new Error('邮箱连接已中断');
      sessions.listen(id);
      retained = true;
    }
  } catch (error) {
    if (account.reconciliation) throw error;
    const classified = classifyError(error);
    const reconnect = error instanceof IncompleteFetchError ||
      ((reused || sessions.reconnecting(id)) && classified.status !== 'login_failed' &&
       (client?.usable === false || classified.status === 'timeout' || error.code === 'NoConnection'));
    const delay = sessions.failed(id, reconnect);
    await pool.query(
      `UPDATE mail_accounts SET status = 'error', verification_status = $1,
       sync_status = $1, failure_count = failure_count + 1, last_error = $2,
       next_retry_at = CASE WHEN date_trunc('milliseconds', sync_requested_at) IS NOT DISTINCT FROM $4::timestamptz
         THEN NOW() + ($5::text || ' seconds')::interval END, sync_locked_at = NULL, updated_at = NOW() WHERE id = $3`,
      [classified.status, classified.reason, id, account.sync_requested_at, String(delay)]
    ).catch(console.error);
    if (reconnect) sessions.request(id, delay * 1000 + 100);
    await audit({ actor:'worker', action:'mail_sync_failed', target:String(id), detail:classified.status }).catch(console.error);
    throw error;
  } finally {
    clearTimeout(watchdog);
    if (!retained && client?.usable) await client.logout().catch(() => client.close());
  }
}

async function refreshImportJob(jobId) {
  await pool.query(
    `UPDATE mail_import_jobs j SET
       waiting_count = s.waiting_count,
       validating_count = s.validating_count,
       syncing_count = s.syncing_count,
       success_count = s.success_count,
       failed_count = s.failed_count,
       status = CASE
         WHEN s.active_count > 0 THEN 'processing'
         WHEN s.failed_count > 0 AND s.success_count > 0 THEN 'partial'
         WHEN s.failed_count > 0 THEN 'failed'
         ELSE 'completed'
       END,
       completed_at = CASE WHEN s.active_count = 0 THEN COALESCE(j.completed_at, NOW()) ELSE NULL END
     FROM (
       SELECT job_id,
         COUNT(*) FILTER (WHERE status IN ('waiting', 'retry_wait'))::int AS waiting_count,
         COUNT(*) FILTER (WHERE status = 'validating')::int AS validating_count,
         COUNT(*) FILTER (WHERE status = 'syncing')::int AS syncing_count,
         COUNT(*) FILTER (WHERE status = 'completed')::int AS success_count,
         COUNT(*) FILTER (WHERE status IN ('format_error', 'duplicate', 'login_failed', 'timeout', 'failed'))::int AS failed_count,
         COUNT(*) FILTER (WHERE status IN ('waiting', 'retry_wait', 'validating', 'syncing'))::int AS active_count
       FROM mail_import_items WHERE job_id = $1 GROUP BY job_id
     ) s WHERE j.id = s.job_id`,
    [jobId]
  );
}

async function processImportItem(item, synchronize) {
  const config = mailProviders[item.provider];
  try {
    const account = await transaction(async db => {
      const result = item.mail_account_id
        ? await db.query('SELECT * FROM mail_accounts WHERE id = $1 AND email = $2 FOR UPDATE', [item.mail_account_id, item.email])
        : await db.query(
          `INSERT INTO mail_accounts(email, provider, app_password_encrypted, host, port, secure,
             status, verification_status, sync_status)
           VALUES ($1, $2, $3, $4, $5, $6, 'pending', 'validating', 'pending')
           ON CONFLICT (email) DO NOTHING RETURNING *`,
          [item.email, item.provider, item.app_password_encrypted, config.host, config.port, config.secure]);
      if (!result.rowCount) {
        await db.query(
          `UPDATE mail_import_items SET status = 'duplicate', failure_reason = '邮箱已存在或已变更',
           app_password_encrypted = NULL, next_retry_at = NULL, completed_at = NOW() WHERE id = $1`, [item.id]);
        return null;
      }
      await db.query(
        `UPDATE mail_import_items SET status = 'syncing', mail_account_id = $1,
         failure_reason = NULL WHERE id = $2`, [result.rows[0].id, item.id]);
      return result.rows[0];
    });
    if (!account) return;
    if (!account.enabled) throw new Error('邮箱已停用');
    await refreshImportJob(item.job_id);
    await synchronize(account);
    await pool.query(
      `UPDATE mail_import_items SET status = 'completed', failure_reason = NULL,
       app_password_encrypted = NULL, next_retry_at = NULL, completed_at = NOW() WHERE id = $1`,
      [item.id]
    );
  } catch (error) {
    const classified = classifyError(error);
    const retryIndex = Math.min(item.attempt_count - 1, retryMinutes.length - 1);
    const shouldRetry = item.attempt_count <= retryMinutes.length;
    await pool.query(
      `UPDATE mail_import_items SET status = $1, failure_reason = $2,
       next_retry_at = CASE WHEN $3::boolean THEN NOW() + ($4::text || ' minutes')::interval ELSE NULL END,
       completed_at = CASE WHEN $3::boolean THEN NULL ELSE NOW() END WHERE id = $5`,
      [shouldRetry ? 'retry_wait' : classified.status, classified.reason, shouldRetry, String(retryMinutes[retryIndex]), item.id]
    );
  } finally {
    await refreshImportJob(item.job_id);
  }
}

async function processImportQueue(synchronize = syncAccount) {
  const claimed = await pool.query(
    `UPDATE mail_import_items SET status = 'validating', attempt_count = attempt_count + 1
     WHERE id IN (
       SELECT id FROM mail_import_items
       WHERE status IN ('waiting', 'retry_wait')
         AND (next_retry_at IS NULL OR next_retry_at <= NOW())
       ORDER BY id LIMIT 25 FOR UPDATE SKIP LOCKED
     ) RETURNING *`
  );
  if (!claimed.rowCount) return;
  const jobIds = [...new Set(claimed.rows.map((row) => row.job_id))];
  await Promise.all(jobIds.map(refreshImportJob));
  await runScheduled(claimed.rows, item => processImportItem(item, synchronize));
}

async function processAccountQueue(pollSeconds, ids = null, sessions = imapSessions) {
  if (ids === null) {
    const tracked = sessions.tracked();
    if (tracked.length) {
      const {rows} = await pool.query(
        `SELECT id, provider, host, port, secure, email, app_password_encrypted, oauth_refresh
         FROM mail_accounts WHERE enabled AND NOT pending_auth AND provider <> 'api' AND id = ANY($1::bigint[])`,
        [tracked]);
      sessions.reconcile(rows);
    }
  }
  const result = await pool.query(
    `SELECT * FROM mail_accounts
     WHERE enabled = TRUE AND NOT pending_auth AND provider <> 'api'
       AND NOT EXISTS (SELECT 1 FROM mail_import_items i WHERE i.mail_account_id = mail_accounts.id
         AND i.status IN ('waiting', 'retry_wait', 'validating', 'syncing'))
       AND (next_retry_at IS NULL OR next_retry_at <= NOW())
       AND (sync_locked_at IS NULL OR sync_locked_at < NOW() - INTERVAL '10 minutes')
       AND CASE WHEN $2::bigint[] IS NOT NULL THEN id = ANY($2::bigint[])
         ELSE sync_requested_at IS NOT NULL OR last_synced_at IS NULL
           OR last_synced_at < NOW() - ($1::text || ' seconds')::interval END
     ORDER BY sync_requested_at DESC NULLS LAST, last_synced_at NULLS FIRST, id
     LIMIT 50`,
    [String(pollSeconds), ids]
  );
  if (ids) {
    const valid = new Set(result.rows.map(row => row.id));
    for (const id of ids) if (!valid.has(id)) sessions.forget(id);
  }
  await runScheduled(result.rows, async account => {
    if (!account.sync_requested_at && sessions.waitingForRetry(account.id)) return;
    try {
      await syncAccount(account, sessions, ids !== null);
    } catch (error) {
      console.error(`IMAP sync failed for account ${account.id}:`, error.message);
    }
  });
}

async function cycle(pollSeconds) {
  await updateRuntimeStatus('worker', 'running');
  await processReconciliation(syncAccount);
  await processImportQueue();
  await Promise.all([processAccountQueue(pollSeconds), syncSources(processMessage, maxMessageBytes, mailRetentionDays).catch(console.error)]);
  await updateRuntimeStatus('worker', 'idle');
}

async function recoverImports() {
  // Called only after acquiring the exclusive worker lock.
  await pool.query('UPDATE mail_accounts SET sync_locked_at = NULL WHERE sync_locked_at IS NOT NULL');
  await pool.query(`UPDATE mail_import_items SET status = 'waiting', next_retry_at = NULL,
    attempt_count = GREATEST(attempt_count - 1, 0) WHERE status IN ('validating', 'syncing')`);
  const pending = await pool.query('SELECT id FROM mail_import_jobs WHERE completed_at IS NULL');
  for (const job of pending.rows) await refreshImportJob(job.id);
}

async function start() {
  await initDatabase();
  const leader = await pool.connect();
  leader.on('error', () => process.exit(1));
  const lock = await leader.query('SELECT pg_try_advisory_lock(74209123) AS held');
  if (!lock.rows[0].held) throw new Error('已有收信进程运行');
  await updateRuntimeStatus('worker', 'starting');
  await recoverImports();
  await pool.query("UPDATE mail_reconciliation SET status='failed',updated_at=NOW() WHERE status IN ('scanning','applying')");
  setInterval(() => pool.query("UPDATE runtime_status SET heartbeat_at = NOW() WHERE service = 'worker'")
    .catch(console.error), 30000).unref();
  console.log(`Mail worker started with concurrency ${globalConcurrency}`);
  let cleanupCounter = 0;
  while (true) {
    const startedAt = Date.now();
    const config = await settings();
    const pollSeconds = config.poll;
    mailRetentionDays = config.retention;
    if (process.env.CHECK_RELEASES === '1' && (!config.checked_at || Date.now() - config.checked_at > 86400000)) {
      checkRelease().catch(console.error);
    }
    try { await cycle(pollSeconds); }
    catch (error) {
      console.error(error.message);
      await updateRuntimeStatus('worker', 'error', '同步队列运行失败');
    }
    cleanupCounter += 1;
    if (cleanupCounter >= Math.ceil(3600 / pollSeconds)) {
      await cleanExpired().catch(console.error);
      cleanupCounter = 0;
    }
    const nextCycle = Math.max(Date.now() + 1000, startedAt + pollSeconds * 1000);
    while (Date.now() < nextCycle) {
      await imapSessions.wait(nextCycle - Date.now());
      const ids = imapSessions.ready();
      if (!ids.length) continue;
      try { await processAccountQueue(pollSeconds, ids); }
      catch (error) {
        console.error('IMAP notification queue:', error.message);
        for (const id of ids) imapSessions.request(id, 5000);
      }
    }
  }
}

module.exports = { syncFolder, processMessage, recoverImports, processImportQueue, processAccountQueue };
if (require.main === module) start().catch((error) => {
  console.error(error);
  process.exit(1);
});
