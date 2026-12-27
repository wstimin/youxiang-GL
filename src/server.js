'use strict';

const path = require('node:path');
const { readFileSync } = require('node:fs');
const express = require('express');
const helmet = require('helmet');
const { ImapFlow } = require('imapflow');
const QRCode = require('qrcode');
const { authenticator } = require('otplib');
const { parseTotpInput, generateTotp } = require('./totp');
const { extractBodyText, publicSenderName, publicSenderText } = require('./extract');
const {
  pool, initDatabase, defaultMailRefreshSeconds, randomToken, digest, encrypt, decrypt, hashPassword,
  verifyPassword, normalizeEmail, validEmail, extractClientIp,
  audit, cleanExpired, transaction
} = require('./lib');

const app = express();
const port = Number(process.env.PORT || 3000);
const sessionHours = Number(process.env.SESSION_HOURS || 12);
const loginLimit = Number(process.env.LOGIN_LIMIT_PER_15_MINUTES || 10);
const mailPageSize = Math.max(1, Math.min(50, Number(process.env.MAIL_PAGE_SIZE || 20)));
const loginFailureLimit = Number(process.env.LOGIN_FAILURE_LIMIT_PER_15_MINUTES || 5);
const workerFreshSeconds = Math.max(90, Number(process.env.IMAP_POLL_SECONDS || 15) * 4);
const { searchBody, parsePublicCursor, makePublicCursor } = require('./search');
const { registerOperations, settings, isNewer, build, validPurchaseUrl } = require('./operations');
const adminAllowedIps = new Set(String(process.env.ADMIN_ALLOWED_IPS || '')
  .split(',').map((item) => item.trim()).filter(Boolean));
const rateBuckets = new Map();
const { registerLoginEntry, checkLoginEntry } = require('./login-entry');
const codeWatch = require('./code-watch').createCodeWatch();
const { expiryDate } = require('../public/expiry');
const { mailProviders, createAlias } = require('./mailboxes');

if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'none'"],
      frameAncestors: ["'none'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));
app.use(express.json({ limit: '32kb' }));
app.use(express.urlencoded({ extended: false, limit: '32kb' }));
app.use('/assets', (req,res,next)=>{
  if (!/^\/(?:[\w-]+\/)*[\w.-]+\.(?:js|css|svg)$/.test(req.path)) return res.sendStatus(404);
  next();
}, express.static(path.join(__dirname, '..', 'public'), {
  etag: true,
  maxAge: '1h',
  index: false
}));

function noStore(res) {
  res.set('Cache-Control', 'no-store, max-age=0');
  res.set('Pragma', 'no-cache');
}

function mailAccountConfig(body, current = null) {
  const provider = String(body.provider || current?.provider || 'icloud').trim().toLowerCase();
  if (!Object.hasOwn(mailProviders, provider)) throw new Error('UNSUPPORTED_MAIL_PROVIDER');
  return { provider, ...mailProviders[provider] };
}

function inferProvider(email, supplied = '') {
  const requested = String(supplied || '').trim().toLowerCase();
  if (Object.hasOwn(mailProviders, requested)) return requested;
  const domain = normalizeEmail(email).split('@')[1] || '';
  if (['icloud.com', 'me.com', 'mac.com'].includes(domain)) return 'icloud';
  if (['gmail.com', 'googlemail.com'].includes(domain)) return 'gmail';
  if (['outlook.com', 'hotmail.com', 'live.com', 'msn.com'].includes(domain)) return 'outlook';
  return '';
}

function parseImportAccount(item) {
  const email = normalizeEmail(item?.email);
  const provider = inferProvider(email, item?.provider);
  const password = String(item?.password || item?.appPassword || '').trim();
  if (!validEmail(email)) return { email, provider, password, error: '邮箱格式无效' };
  if (!provider) return { email, provider, password, error: '无法识别邮箱服务商' };
  if (password.length < 8) return { email, provider, password, error: '授权密码至少需要 8 个字符' };
  return { email, provider, password, error: '' };
}

function importJobResponse(job, items = []) {
  const retryableStatuses = new Set(['login_failed', 'timeout', 'failed']);
  return {
    id: job.id,
    importType: job.import_type,
    total: job.total_count,
    waiting: job.waiting_count,
    validating: job.validating_count,
    syncing: job.syncing_count,
    succeeded: job.success_count,
    failed: job.failed_count,
    retryable: items.filter((item) => retryableStatuses.has(item.status)).length,
    status: job.status,
    createdAt: job.created_at,
    completedAt: job.completed_at,
    items: items.map((item) => ({
      id: item.id,
      email: item.email,
      provider: item.provider,
      status: item.status,
      failureReason: item.failure_reason || '',
      attemptCount: item.attempt_count,
      nextRetryAt: item.next_retry_at,
      completedAt: item.completed_at
    }))
  };
}

async function createMailImportItem(client, jobId, item, status = 'waiting', failureReason = '') {
  await client.query(
    `INSERT INTO mail_import_items(
       job_id, email, provider, app_password_encrypted, status, failure_reason, completed_at
     ) VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $5 = 'waiting' THEN NULL ELSE NOW() END)`,
    [
      jobId,
      item.email,
      item.provider || 'unknown',
      status === 'waiting' ? encrypt(item.password) : null,
      status,
      failureReason || null
    ]
  );
}

function adminMailMessageResponse(row) {
  return {
    id: row.id,
    folders: Array.isArray(row.mailbox_paths) ? row.mailbox_paths : [],
    mailbox: row.address || '未归类邮箱',
    sender: row.sender,
    recipients: decrypt(row.recipients_encrypted) || '',
    subject: row.subject,
    truncated: row.truncated,
    body: extractBodyText(decrypt(row.body_text_encrypted), ''),
    receivedAt: row.received_at
  };
}

function readCookie(req, name) {
  const cookies = String(req.headers.cookie || '').split(';');
  for (const cookie of cookies) {
    const [key, ...parts] = cookie.trim().split('=');
    if (key === name) return decodeURIComponent(parts.join('='));
  }
  return '';
}

function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const current = rateBuckets.get(key);
  if (!current || current.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfter: 0 };
  }
  current.count += 1;
  return {
    allowed: current.count <= max,
    retryAfter: Math.max(1, Math.ceil((current.resetAt - now) / 1000))
  };
}

async function failureGuard(action, ip, max, windowMinutes = 15) {
  const result = await pool.query(
    `SELECT COUNT(*)::int AS count,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (
        MIN(created_at) + ($3::text || ' minutes')::interval - NOW()
      )))::int) AS retry_after
     FROM audit_logs
     WHERE action = $1 AND ip_digest = $2
       AND created_at > NOW() - ($3::text || ' minutes')::interval`,
    [action, digest(ip), String(windowMinutes)]
  );
  const row = result.rows[0];
  return { allowed: row.count < max, retryAfter: row.retry_after || windowMinutes * 60 };
}

async function findPublicAlias(token) {
  if (token.length < 20 || token.length > 200) return null;
  const result = await pool.query(
    `SELECT a.id, a.address, a.token_expires_at,
            ma.enabled AS account_enabled, ma.status AS account_status,
            ma.last_synced_at, ma.last_checked_at
     FROM aliases a
     JOIN mail_accounts ma ON ma.id = a.mail_account_id
     WHERE a.token_digest = $1 AND a.enabled = TRUE
       AND (a.token_expires_at IS NULL OR a.token_expires_at > NOW())`,
    [digest(token)]
  );
  return result.rows[0] || null;
}

function normalizePublicToken(value) {
  const input = String(value || '').trim();
  if (!input) return '';
  const direct = input.match(/^cv_[A-Za-z0-9_-]{17,197}$/);
  if (direct) return direct[0];
  const exported = input.match(/(?:^|--)\s*(cv_[A-Za-z0-9_-]{17,197})\s*$/);
  return exported ? exported[1] : '';
}

function publicMailboxResponse(alias, stats, runtime) {
  let state = 'updating';
  if (!alias.account_enabled) state = 'paused';
  else if (!runtime?.fresh) state = 'delayed';
  else if (alias.account_status === 'connected') state = 'ready';
  else if (alias.account_status === 'error') state = 'delayed';
  return {
    address: alias.address,
    state,
    lastSyncedAt: alias.last_synced_at,
    lastCheckedAt: alias.last_checked_at,
    lastMessageAt: stats.latest_received_at,
    oldestMessageAt: stats.oldest_received_at,
    totalMessages: stats.total_count,
    refreshAfterSeconds: runtime?.refresh || defaultMailRefreshSeconds()
  };
}

function publicMailMessageResponse(message) {
  return {
    id: message.id,
    sender: publicSenderText(message.sender),
    subject: message.subject,
    bodyPreview: extractBodyText(message.body_preview, ''),
    receivedAt: message.received_at
  };
}

function publicCodeMessageResponse(message) {
  return {
    id: message.id,
    sender: publicSenderText(message.sender),
    subject: message.subject,
    code: decrypt(message.code_encrypted) || '',
    codeMasked: message.code_masked || '',
    confidence: message.confidence,
    receivedAt: message.received_at,
    expiresAt: message.code_expires_at
  };
}

function totpEntryResponse(entry, secret) {
  return {
    id: entry.id,
    ...generateTotp(secret),
    issuer: entry.issuer || '',
    accountName: entry.account_name || '',
    secretHint: secret.slice(-4)
  };
}

async function convertStandaloneTotp({secret, issuer:issuerInput, accountName:accountNameInput}, save) {
  const parsed = parseTotpInput(secret);
  const issuer = parsed.issuer || String(issuerInput || '').trim().slice(0, 120);
  const accountName = parsed.accountName || String(accountNameInput || '').trim().slice(0, 160);
  if (!save) return totpEntryResponse({issuer,account_name:accountName}, parsed.secret);
  const result = await pool.query(
    `INSERT INTO totp_entries(
       secret_encrypted, secret_fingerprint, secret_hint, issuer, account_name, last_used_at
     ) VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (secret_fingerprint) DO UPDATE SET
       issuer = CASE WHEN EXCLUDED.issuer = '' THEN totp_entries.issuer ELSE EXCLUDED.issuer END,
       account_name = CASE WHEN EXCLUDED.account_name = '' THEN totp_entries.account_name ELSE EXCLUDED.account_name END,
       last_used_at = NOW(), updated_at = NOW()
     RETURNING id, issuer, account_name`,
    [encrypt(parsed.secret), digest(`totp:${parsed.secret}`), parsed.secret.slice(-4), issuer, accountName]
  );
  return totpEntryResponse(result.rows[0], parsed.secret);
}

function adminNetwork(req, res, next) {
  if (!adminAllowedIps.size || adminAllowedIps.has(extractClientIp(req))) return next();
  return res.status(403).json({ error: '此网络无权访问管理端' });
}

async function readAdminSession(req) {
  const sessionToken = readCookie(req, 'cv_session');
  if (!sessionToken) return '请先登录';
  const result = await pool.query(
    `SELECT s.csrf_token, s.expires_at, u.id, u.email, u.role, u.totp_secret_encrypted,
       (SELECT login_path FROM system_settings) AS login_path
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id_hash = $1 AND s.expires_at > NOW() AND u.role = 'admin'`,
    [digest(sessionToken)]
  );
  if (!result.rowCount) return '登录已失效';
  req.admin = result.rows[0];
  req.sessionToken = sessionToken;
}

async function sessionAuth(req, res, next) {
  const error = await readAdminSession(req);
  if (error) return res.status(401).json({ error });
  next();
}

function csrf(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const supplied = String(req.headers['x-csrf-token'] || '');
  if (!supplied || supplied !== req.admin.csrf_token) {
    return res.status(403).json({ error: '安全校验失败，请刷新页面' });
  }
  next();
}

function adminApi(handler) {
  return [adminNetwork, sessionAuth, csrf, async (req, res, next) => {
    noStore(res);
    try { await handler(req, res); } catch (error) { next(error); }
  }];
}

async function createSession(userId, req, res) {
  const token = randomToken(32);
  const csrfToken = randomToken(24);
  await pool.query(
    `INSERT INTO sessions(id_hash, user_id, csrf_token, ip_digest, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5, NOW() + ($6 || ' hours')::interval)`,
    [
      digest(token), userId, csrfToken, digest(extractClientIp(req)),
      String(req.headers['user-agent'] || '').slice(0, 300), String(sessionHours)
    ]
  );
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `cv_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionHours * 3600}${secure}`);
  return csrfToken;
}

const { panelSetup, registerSetup } = require('./setup');
registerSetup(app, { adminNetwork, noStore, rateLimit });

async function ensureAdmin() {
  if (panelSetup()) return;
  const result = await pool.query('SELECT COUNT(*)::int AS count FROM users');
  if (result.rows[0].count > 0) return;
  const email = normalizeEmail(process.env.ADMIN_EMAIL);
  const password = String(process.env.ADMIN_PASSWORD || '');
  if (!validEmail(email) || password.length < 8 || password.startsWith('replace-')) {
    throw new Error('Set a valid ADMIN_EMAIL and an ADMIN_PASSWORD of at least 8 characters before first boot');
  }
  const passwordHash = await hashPassword(password);
  await pool.query('INSERT INTO users(email, password_hash) VALUES ($1, $2)', [email, passwordHash]);
  console.log(`Initial administrator created: ${email}`);
}

async function testImap({ email, password, accessToken, host = 'imap.mail.me.com', port: imapPort = 993, secure = true }) {
  const client = new ImapFlow({
    host, port: Number(imapPort), secure: Boolean(secure),
    auth: accessToken ? { user:email, accessToken } : { user: email, pass: password },
    logger: false,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000
  });
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    lock.release();
  } finally {
    if (client.usable) await client.logout().catch(() => {});
  }
}

app.get('/health', async (_req, res) => {
  noStore(res);
  try {
    await pool.query('SELECT 1');
    const worker = await pool.query("SELECT status, heartbeat_at FROM runtime_status WHERE service = 'worker'");
    const heartbeat = worker.rows[0]?.heartbeat_at;
    const workerHealthy = heartbeat && Date.now() - new Date(heartbeat).getTime() < workerFreshSeconds * 1000;
    res.json({ ok: true, database: 'ok', heartbeat, worker: workerHealthy ? worker.rows[0].status : 'stale' });
  } catch (_error) {
    res.status(503).json({ ok: false, database: 'error', worker: 'unknown' });
  }
});
const homepage = readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
app.get('/', async (_req, res) => {
  noStore(res);
  const { purchaseUrl } = await settings();
  const button = validPurchaseUrl(purchaseUrl)
    ? `<a id="mail-purchase" class="btn btn-primary btn-sm" href="${new URL(purchaseUrl).href.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}" target="_blank" rel="noopener noreferrer" aria-label="邮箱购买（新标签页打开）"><i data-lucide="shopping-cart" class="icon"></i><span>邮箱购买</span></a>`
    : '';
  res.type('html').send(homepage.replace('<!-- mail-purchase -->', () => button));
});
codeWatch.register(app, normalizePublicToken, noStore);
app.post('/api/query', async (req, res, next) => {
  noStore(res);
  const ip = extractClientIp(req);
  try {
    const token = normalizePublicToken(req.body.token);
    if (!token) {
      await audit({ actor: 'public', action: 'query_failed', ip, detail: 'invalid token format' });
      return res.status(401).json({ error: '查询密钥格式错误' });
    }
    const alias = await findPublicAlias(token);
    if (!alias) {
      await audit({ actor: 'public', action: 'query_failed', ip, detail: 'unknown token' });
      return res.status(401).json({ error: '查询密钥无效或已失效' });
    }
    const limit = Math.max(1, Math.min(50, Number.parseInt(req.body.limit, 10) || mailPageSize));
    const keyword = String(req.body.keyword || '').trim().slice(0, 120);
    const codeOnly = String(req.body.status || '') === 'code';
    const cursor = parsePublicCursor(req.body.cursor);
    if (!cursor) return res.status(400).json({ error: '邮件游标无效' });
    const days = req.body.searchDays == null ? null : Number(req.body.searchDays);
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 30)) {
      return res.status(400).json({error:'请选择有效的收件时间'});
    }
    const full = req.body.fullText === true && !codeOnly && keyword;
    const searchDays = full ? Math.min(days ?? 30, (await settings()).retention) : days;
    const [messageResult, statsResult, runtimeResult] = await Promise.all([
      full ? searchBody({id:alias.id, token_digest:digest(token)}, keyword, cursor, limit, searchDays) : pool.query(
      `SELECT id, sender, subject, body_preview, received_at, received_at::text AS cursor_time,
              code_encrypted, code_masked, confidence, code_expires_at
       FROM mail_messages
       WHERE alias_id = $1 AND mail_expires_at > NOW()
         AND ($2 = '' OR sender ILIKE '%' || $2 || '%' OR subject ILIKE '%' || $2 || '%'
              OR body_preview ILIKE '%' || $2 || '%')
         AND ($7::int IS NULL OR received_at >= NOW() - $7::int * interval '1 day')
         AND ($3::boolean = FALSE OR (code_encrypted IS NOT NULL AND code_expires_at > NOW()))
         AND ($4::timestamptz IS NULL OR (received_at, id) < ($4::timestamptz, $5::bigint))
       ORDER BY received_at DESC, id DESC LIMIT $6`,
      [alias.id, keyword, codeOnly, cursor.receivedAt, cursor.id, limit + 1, searchDays]
    ), pool.query(
      `SELECT COUNT(*)::int AS total_count,
              MIN(received_at) AS oldest_received_at,
              MAX(received_at) AS latest_received_at
       FROM mail_messages
       WHERE alias_id = $1 AND mail_expires_at > NOW()
         AND ($2::int IS NULL OR received_at >= NOW() - $2::int * interval '1 day')`,
      [alias.id, searchDays]
    ), pool.query(
      `SELECT status, refresh_seconds AS refresh,
              heartbeat_at > NOW() - ($1::text || ' seconds')::interval AS fresh
       FROM system_settings LEFT JOIN runtime_status ON service = 'worker'`,
      [String(workerFreshSeconds)]
    )]);
    await audit({ actor: `alias:${alias.id}`, action: 'query_success', target: String(alias.id), ip });
    const messages = messageResult.rows.slice(0, limit).map(codeOnly ? publicCodeMessageResponse : publicMailMessageResponse);
    const hasMore = messageResult.rows.length > limit;
    return res.json({
      mailbox: publicMailboxResponse(alias, statsResult.rows[0], runtimeResult.rows[0]),
      messages,
      nextCursor: makePublicCursor(hasMore ? messageResult.rows[limit - 1] : messageResult.scannedThrough)
    });
  } catch (error) { next(error); }
});

app.post('/api/query/message', async (req, res, next) => {
  noStore(res);
  const ip = extractClientIp(req);
  try {
    const token = normalizePublicToken(req.body.token);
    const messageId = Number.parseInt(req.body.messageId, 10);
    if (!token || !Number.isSafeInteger(messageId) || messageId < 1) {
      return res.status(400).json({ error: '查询参数无效' });
    }
    const alias = await findPublicAlias(token);
    if (!alias) return res.status(401).json({ error: '查询密钥无效或已失效' });
    const result = await pool.query(
      `SELECT id, sender, subject, body_text_encrypted, truncated,
              body_preview, received_at
       FROM mail_messages
       WHERE id = $1 AND alias_id = $2 AND mail_expires_at > NOW()`,
      [messageId, alias.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: '邮件不存在或已过期' });
    await audit({ actor: `alias:${alias.id}`, action: 'query_message_success', target: String(messageId), ip });
    const row = result.rows[0];
    const message = publicMailMessageResponse(row);
    message.truncated = row.truncated;
    message.body = extractBodyText(decrypt(row.body_text_encrypted), '');
    return res.json({ message });
  } catch (error) { next(error); }
});

const {batchReader, auditBatch} = require('./batch');

app.post('/api/query/batch', async (req, res, next) => {
  noStore(res);
  const ip = extractClientIp(req);
  try {
    if (!Array.isArray(req.body.tokens) || !req.body.tokens.length) {
      return res.status(400).json({ error: '请至少输入一个查询密钥' });
    }
    if (req.body.tokens.length > 50) {
      return res.status(400).json({ error: '每次最多查询 50 个密钥' });
    }

    const keyword = String(req.body.keyword || '').trim().slice(0, 120);
    const tokens = req.body.tokens.map(normalizePublicToken);
    const tokenDigests = tokens.map((token) => token ? digest(token) : null);
    const matches = await readCodes(tokenDigests, keyword, req.body.includePrevious === true);
    const results = tokenDigests.map((hash, index) => {
      const match = matches.get(hash);
      if (!match) return { index, status: hash ? 'invalid' : 'invalid_format', message: null };
      return { index, ...match };
    });
    const invalidCount = results.filter((item) => item.status === 'invalid' || item.status === 'invalid_format').length;
    await auditBatch({
      action: invalidCount === results.length ? 'query_batch_failed' : 'query_batch_success',
      ip,
      detail: `requested=${results.length};invalid=${invalidCount}`
    });
    return res.json({ results, refreshAfterSeconds: 15 });
  } catch (error) { next(error); }
});

const readCodes = batchReader(async (hashes, keyword, includePrevious) => {
  const {rows} = await pool.query(
    `SELECT a.id, a.address, a.token_digest,
         v.id AS message_id, v.sender, v.subject, v.mailbox_paths, v.code_encrypted, v.received_at, v.expires_at
       FROM aliases a
       LEFT JOIN LATERAL (
         SELECT id, sender, subject, mailbox_paths, code_encrypted, received_at, code_expires_at AS expires_at
         FROM mail_messages
         WHERE alias_id = a.id AND mail_expires_at > NOW() AND code_expires_at > NOW() AND code_encrypted IS NOT NULL
           AND ($2 = '' OR sender ILIKE '%' || $2 || '%' OR subject ILIKE '%' || $2 || '%' OR body_preview ILIKE '%' || $2 || '%')
         ORDER BY received_at DESC, id DESC LIMIT $3
       ) v ON TRUE
       WHERE a.token_digest = ANY($1::text[]) AND a.enabled = TRUE
         AND (a.token_expires_at IS NULL OR a.token_expires_at > NOW())
       ORDER BY a.id, v.received_at DESC, v.id DESC`,
    [hashes, keyword, includePrevious ? 2 : 1]
  );
  const results = new Map();
  for (const alias of rows) {
    const message = alias.message_id ? {
      id: alias.message_id,
      code: decrypt(alias.code_encrypted),
      sender: publicSenderName(alias.sender),
      subject: alias.subject,
      folders: Array.isArray(alias.mailbox_paths) ? alias.mailbox_paths : [],
      receivedAt: alias.received_at,
      expiresAt: alias.expires_at
    } : null;
    const latest = results.get(alias.token_digest);
    if (latest) latest.previous = message;
    else results.set(alias.token_digest, {
      address: alias.address, status: message ? 'received' : 'waiting', message
    });
  }
  return results;
});

app.post('/api/query/batch-inbox', async (req, res, next) => {
  noStore(res);
  const ip = extractClientIp(req);
  try {
    if (!Array.isArray(req.body.tokens) || !req.body.tokens.length) {
      return res.status(400).json({ error: '请至少输入一个查询密钥' });
    }
    if (req.body.tokens.length > 50) {
      return res.status(400).json({ error: '每次最多查询50个密钥' });
    }
    const tokens = req.body.tokens.map(normalizePublicToken);
    const keyword = String(req.body.keyword || '').trim().slice(0, 120);
    const requestedLimit = Number.parseInt(req.body.limitPerMailbox, 10);
    const limitPerMailbox = Math.max(1, Math.min(50, requestedLimit || 20));
    const cursor = parsePublicCursor(req.body.cursor);
    if (!cursor) return res.status(400).json({ error: '邮件游标无效' });
    if (cursor.receivedAt && tokens.length !== 1) {
      return res.status(400).json({ error: '批量续页时每次只能加载一个邮箱' });
    }
    const tokenDigests = tokens.map((token) => token ? digest(token) : null);
    const matches = await readInbox(tokenDigests, keyword, limitPerMailbox, cursor.receivedAt, cursor.id);
    const results = tokenDigests.map((hash, index) => {
      const match = matches.get(hash);
      if (!match) return { index, status: hash ? 'invalid' : 'invalid_format', mailbox: null, messages: [], nextCursor: null };
      return { index, ...match };
    });
    const invalidCount = results.filter((item) => item.status === 'invalid' || item.status === 'invalid_format').length;
    await auditBatch({
      action: invalidCount === results.length ? 'query_batch_inbox_failed' : 'query_batch_inbox_success',
      ip,
      detail: `requested=${results.length};invalid=${invalidCount};keyword=${keyword ? 'yes' : 'no'}`
    });
    return res.json({ results, keyword, limitPerMailbox });
  } catch (error) { next(error); }
});

const readInbox = batchReader(async (hashes, keyword, limitPerMailbox, before, beforeId) => {
  const {rows} = await pool.query(
    `SELECT a.token_digest, a.address, ma.enabled AS account_enabled, ma.status AS account_status,
            ma.last_synced_at, ma.last_checked_at, rt.fresh, rt.refresh,
            stats.total_count, stats.matched_count, stats.latest_received_at, m.*
     FROM aliases a JOIN mail_accounts ma ON ma.id = a.mail_account_id
     LEFT JOIN (
       SELECT refresh_seconds AS refresh, heartbeat_at > NOW() - $6::int * interval '1 second' AS fresh
       FROM system_settings LEFT JOIN runtime_status ON service = 'worker'
     ) rt ON TRUE
     CROSS JOIN LATERAL (
       SELECT COUNT(*)::int AS total_count, MAX(received_at) AS latest_received_at,
              COUNT(*) FILTER (WHERE $2 = '' OR sender ILIKE '%' || $2 || '%' OR subject ILIKE '%' || $2 || '%'
                              OR body_preview ILIKE '%' || $2 || '%')::int AS matched_count
       FROM mail_messages WHERE alias_id = a.id AND mail_expires_at > NOW()
     ) stats
     LEFT JOIN LATERAL (
       SELECT id, sender, subject, body_preview, received_at, received_at::text AS cursor_time
       FROM mail_messages
       WHERE alias_id = a.id AND mail_expires_at > NOW()
         AND ($2 = '' OR sender ILIKE '%' || $2 || '%' OR subject ILIKE '%' || $2 || '%' OR body_preview ILIKE '%' || $2 || '%')
         AND ($4::timestamptz IS NULL OR (received_at, id) < ($4::timestamptz, $5::bigint))
       ORDER BY received_at DESC, id DESC LIMIT $3::int + 1
     ) m ON TRUE
     WHERE a.token_digest = ANY($1::text[]) AND a.enabled = TRUE
       AND (a.token_expires_at IS NULL OR a.token_expires_at > NOW())
     ORDER BY a.id, m.received_at DESC, m.id DESC`,
    [hashes, keyword, limitPerMailbox, before, beforeId, workerFreshSeconds]
  );
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.token_digest)) grouped.set(row.token_digest, []);
    grouped.get(row.token_digest).push(row);
  }
  const results = new Map();
  for (const [hash, items] of grouped) {
    const [alias] = items;
    const {fresh, refresh, total_count, latest_received_at, matched_count} = alias;
    const mailbox = publicMailboxResponse(alias, {total_count, latest_received_at}, {fresh, refresh});
    mailbox.matchedMessages = matched_count;
    const visible = alias.id ? items.slice(0, limitPerMailbox) : [];
    results.set(hash, {
      status: visible.length ? 'ready' : 'empty',
      mailbox, messages: visible.map(publicMailMessageResponse),
      nextCursor: items.length > limitPerMailbox ? makePublicCursor(visible.at(-1)) : null
    });
  }
  return results;
});

app.post('/api/query/totp', async (req, res, next) => {
  noStore(res);
  const ip = extractClientIp(req);
  const limit = rateLimit(`query-totp-code:${ip}`, 60, 10 * 60 * 1000);
  if (!limit.allowed) return res.status(429).json({ error: '2FA 查询过于频繁，请稍后再试' });
  try {
    const failure = await failureGuard('totp_failed', ip, 20);
    if (!failure.allowed) {
      res.set('Retry-After', String(failure.retryAfter));
      return res.status(429).json({ error: `无效 2FA 密钥输入次数过多，请在 ${failure.retryAfter} 秒后重试` });
    }
    const requested = Array.isArray(req.body.entries)
      ? req.body.entries.slice(0, 50)
      : [{ secret: req.body.secret, issuer: req.body.issuer, accountName: req.body.accountName }];
    if (!requested.length) return res.status(400).json({ error: '请输入至少一个 2FA 密钥' });
    const save = req.body.save === true;
    const converted = [];
    for (const item of requested) converted.push(await convertStandaloneTotp(item || {}, save));
    await audit({ actor:'public', action:'totp_converted', target:save ? converted.map(item=>item.id).join(',') : '', ip });
    res.json({ totps: converted });
  } catch (error) {
    if (/TOTP|HOTP|2FA|Base32|otpauth/.test(error.message || '')) {
      await audit({ actor: 'public', action: 'totp_failed', ip, detail: 'invalid input' });
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

app.post('/api/admin/login', adminNetwork, checkLoginEntry, async (req, res, next) => {
  noStore(res);
  const ip = extractClientIp(req);
  const limit = rateLimit(`login:${ip}`, loginLimit, 15 * 60 * 1000);
  if (!limit.allowed) return res.status(429).json({ error: '登录尝试过多，请稍后再试' });
  try {
    const email = normalizeEmail(req.body.email);
    const password = String(req.body.password || '');
    const failure = await failureGuard('login_failed', ip, loginFailureLimit);
    if (!failure.allowed) {
      res.set('Retry-After', String(failure.retryAfter));
      return res.status(429).json({ error: `登录失败次数过多，请在 ${failure.retryAfter} 秒后重试` });
    }
    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    const user = result.rows[0];
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      await audit({ actor: email || 'unknown', action: 'login_failed', ip });
      return res.status(401).json({ error: '邮箱或密码不正确' });
    }
    if (user.totp_secret_encrypted) {
      const challenge = randomToken(24);
      await pool.query(
        `INSERT INTO login_challenges(id_hash, user_id, expires_at)
         VALUES ($1, $2, NOW() + INTERVAL '5 minutes')`,
        [digest(challenge), user.id]
      );
      return res.json({ requiresTotp: true, challenge });
    }
    await createSession(user.id, req, res);
    await audit({ actor: `user:${user.id}`, action: 'login_success', ip });
    res.json({ ok: true });
  } catch (error) { next(error); }
});

app.post('/api/admin/login/totp', adminNetwork, checkLoginEntry, async (req, res, next) => {
  noStore(res);
  const ip = extractClientIp(req);
  const limit = rateLimit(`login-totp:${ip}`, loginLimit, 15 * 60 * 1000);
  if (!limit.allowed) return res.status(429).json({ error: '动态验证码尝试过多，请稍后再试' });
  try {
    const challenge = String(req.body.challenge || '');
    const code = String(req.body.code || '').replace(/\s/g, '');
    const result = await pool.query(
      `SELECT c.user_id, u.totp_secret_encrypted FROM login_challenges c
       JOIN users u ON u.id = c.user_id
       WHERE c.id_hash = $1 AND c.expires_at > NOW()`,
      [digest(challenge)]
    );
    if (!result.rowCount || !authenticator.check(code, decrypt(result.rows[0].totp_secret_encrypted))) {
      await audit({ actor: 'admin-challenge', action: 'login_totp_failed', ip });
      return res.status(401).json({ error: '动态验证码不正确' });
    }
    await pool.query('DELETE FROM login_challenges WHERE id_hash = $1', [digest(challenge)]);
    await createSession(result.rows[0].user_id, req, res);
    await audit({ actor: `user:${result.rows[0].user_id}`, action: 'login_totp_success', ip });
    res.json({ ok: true });
  } catch (error) { next(error); }
});

app.get('/api/admin/state', ...adminApi(async (req, res) => {
  const currentSessionHash = digest(req.sessionToken);
  const [accountOptions, recent, metrics, runtime, sessions, trend] = await Promise.all([
    pool.query(`SELECT id, email FROM mail_accounts ORDER BY email`),
    pool.query(`SELECT mm.id, mm.alias_id, a.address, mm.sender, mm.subject, mm.mailbox_paths, mm.received_at
      FROM mail_messages mm LEFT JOIN aliases a ON a.id = mm.alias_id
      WHERE mm.mail_expires_at > NOW()
      ORDER BY mm.received_at DESC LIMIT 10`),
    pool.query(`SELECT
      (SELECT COUNT(*) FROM audit_logs WHERE action = 'query_success' AND created_at >= CURRENT_DATE)::int AS queries_today,
      (SELECT COUNT(*) FROM audit_logs WHERE action = 'query_failed' AND created_at >= CURRENT_DATE)::int AS query_failures_today,
      (SELECT COUNT(*) FROM audit_logs WHERE action = 'totp_converted' AND created_at >= CURRENT_DATE)::int AS totp_conversions_today,
      (SELECT COUNT(*) FROM audit_logs WHERE action = 'login_failed' AND created_at >= CURRENT_DATE)::int AS login_failures_today,
      (SELECT COUNT(*) FROM mail_messages WHERE mail_expires_at > NOW() AND received_at >= CURRENT_DATE AND received_at < CURRENT_DATE + INTERVAL '1 day')::int AS mail_received_today,
      (SELECT COUNT(*) FROM mail_messages WHERE mail_expires_at > NOW() AND received_at >= CURRENT_DATE - INTERVAL '1 day' AND received_at < CURRENT_DATE)::int AS mail_received_yesterday,
      (SELECT COUNT(*) FROM mail_accounts)::int AS mail_accounts,
      (SELECT count(*) FROM api_sources WHERE last_error IS NOT NULL AND last_error<>'')::int AS source_errors,
      (SELECT COUNT(*) FROM mail_accounts WHERE enabled AND status='error')::int AS errors,
      (SELECT COUNT(*) FROM aliases)::int AS total_aliases,
      (SELECT COUNT(*) FROM aliases WHERE enabled = TRUE)::int AS active_aliases,
      (SELECT COUNT(*) FROM aliases WHERE enabled = FALSE)::int AS disabled_aliases,
      (SELECT COUNT(*) FROM aliases WHERE token_encrypted IS NOT NULL)::int AS recoverable_aliases,
      (SELECT COUNT(*) FROM aliases WHERE created_at >= CURRENT_DATE - INTERVAL '6 days')::int AS aliases_created_last_7_days,
      (SELECT COUNT(*) FROM mail_messages WHERE mail_expires_at > NOW() AND code_expires_at IS NOT NULL AND received_at >= CURRENT_DATE AND received_at < CURRENT_DATE + INTERVAL '1 day')::int AS codes_extracted_today,
      (SELECT COUNT(*) FROM mail_messages WHERE mail_expires_at > NOW() AND code_expires_at IS NOT NULL AND received_at >= CURRENT_DATE - INTERVAL '1 day' AND received_at < CURRENT_DATE)::int AS codes_extracted_yesterday,
      (SELECT COUNT(*) FROM totp_entries)::int AS totp_accounts,
      (SELECT COUNT(*) FROM totp_entries WHERE created_at >= CURRENT_DATE AND created_at < CURRENT_DATE + INTERVAL '1 day')::int AS totp_created_today`),
    pool.query(
      `SELECT service, status, detail, heartbeat_at,
        heartbeat_at > NOW() - ($1::text || ' seconds')::interval AS fresh
       FROM runtime_status ORDER BY service`,
      [String(workerFreshSeconds)]
    ),
    pool.query(`SELECT session_id, user_agent, created_at, expires_at, (id_hash = $1) AS current
      FROM sessions WHERE user_id = $2 AND expires_at > NOW() ORDER BY created_at DESC`, [currentSessionHash, req.admin.id]),
    pool.query(`SELECT to_char(current_date - n, 'MM/DD') AS label, count(m.id)::int AS count
      FROM generate_series(6, 0, -1) AS n LEFT JOIN mail_messages m
      ON m.mail_expires_at > NOW() AND m.received_at >= current_date - n AND m.received_at < current_date - n + 1 GROUP BY n ORDER BY n DESC`)
  ]);
  const config = await settings();
  const maintenance = await pool.query('SELECT operation,status,step FROM maintenance_jobs ORDER BY id DESC LIMIT 1');
  res.json({
    csrfToken: req.admin.csrf_token,
    loginPath: req.admin.login_path,
    maintenance:maintenance.rows[0],
    update:config.release_version && !config.check_error && isNewer(config.release_version,build.version) ? config.release_version : null,
    admin: { email: req.admin.email, totpEnabled: Boolean(req.admin.totp_secret_encrypted) },
    accountOptions: accountOptions.rows,
    recent: recent.rows,
    trend: trend.rows,
    mailRetentionDays:config.retention,
    metrics: metrics.rows[0],
    runtime: runtime.rows,
    sessions: sessions.rows
  });
}));

app.get('/api/admin/lists/:resource', ...adminApi(async (req, res) => {
  const resource = String(req.params.resource || '');
  const requestedPage = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const pageSize = Math.max(1, Math.min(50, Number.parseInt(req.query.pageSize, 10) || 10));
  const keyword = String(req.query.keyword || '').trim().slice(0, 120);
  let countSql = '';
  let rowsSql = '';
  let params = [];

  if (resource === 'accounts') {
    params = [keyword];
    const filter = req.query.status;
    const condition = filter==='error' ? "AND enabled AND status='error'" :
      filter==='pending' ? 'AND pending_auth' : filter==='paused' ? 'AND NOT enabled AND NOT pending_auth' : '';
    const where = `WHERE ($1 = '' OR email ILIKE '%' || $1 || '%' OR provider ILIKE '%' || $1 || '%' OR status ILIKE '%' || $1 || '%' OR account_label ILIKE '%' || $1 || '%') ${condition}`;
    countSql = `SELECT COUNT(*)::int AS total FROM mail_accounts ${where}`;
    rowsSql = `SELECT id, email, account_label, pending_auth, (oauth_refresh IS NOT NULL) AS oauth, provider, host, port, secure, enabled, status, last_error, last_synced_at, last_checked_at, sync_requested_at, next_retry_at, created_at
      FROM mail_accounts ${where} ORDER BY id DESC LIMIT $2 OFFSET $3`;
  } else if (resource === 'aliases') {
    const accountId = Number.parseInt(req.query.accountId, 10) || null;
    const enabled = req.query.status === 'enabled' ? true : req.query.status === 'disabled' ? false : null;
    params = [keyword, accountId, enabled];
    const filter = new Map([
      ['expired', 'AND a.token_expires_at <= NOW()'],
      ['expiring', "AND a.token_expires_at > NOW() AND a.token_expires_at <= NOW() + interval '72 hours'"],
      ['distributed', 'AND a.distributed_at IS NOT NULL'],
      ['undistributed', 'AND a.distributed_at IS NULL'],
      ['new', 'AND a.exported_at IS NULL'],
      ['linked', 'AND a.code_link_digest IS NOT NULL'],
      ['unlinked', 'AND a.code_link_digest IS NULL']
    ]).get(req.query.status) || '';
    const where = `WHERE ($1 = '' OR a.address ILIKE '%' || $1 || '%' OR a.label ILIKE '%' || $1 || '%'
        OR a.distribution_note ILIKE '%' || $1 || '%')
      AND ($2::bigint IS NULL OR a.mail_account_id = $2)
      AND ($3::boolean IS NULL OR a.enabled = $3)
      ${filter}`;
    countSql = `SELECT COUNT(*)::int AS total FROM aliases a ${where}`;
    rowsSql = `SELECT a.id, a.mail_account_id, m.email AS mail_account_email, a.address, a.label, a.enabled,
      (a.code_link_digest IS NOT NULL) AS has_code_link, a.code_link_revision,
      a.token_hint, a.token_expires_at, a.created_at, a.key_version, a.exported_at, a.distributed_at, a.distribution_note,
      (SELECT count(*)::int FROM mail_messages WHERE alias_id = a.id AND mail_expires_at > NOW()) AS message_count, (a.token_encrypted IS NOT NULL) AS token_recoverable,
      (SELECT received_at FROM mail_messages v WHERE v.alias_id = a.id AND v.mail_expires_at > NOW() ORDER BY received_at DESC LIMIT 1) AS last_received_at
      FROM aliases a JOIN mail_accounts m ON m.id = a.mail_account_id ${where}
      ORDER BY a.id DESC LIMIT $4 OFFSET $5`;
  } else if (resource === 'totp') {
    params = [keyword];
    const where = `WHERE ($1 = '' OR issuer ILIKE '%' || $1 || '%' OR account_name ILIKE '%' || $1 || '%' OR secret_hint ILIKE '%' || $1 || '%')`;
    countSql = `SELECT COUNT(*)::int AS total FROM totp_entries ${where}`;
    rowsSql = `SELECT id, secret_hint, issuer, account_name, legacy_alias_address, last_used_at, created_at
      FROM totp_entries ${where} ORDER BY id DESC LIMIT $2 OFFSET $3`;
  } else if (resource === 'unmatched') {
    params = [keyword];
    const where = `WHERE ($1 = '' OR sender ILIKE '%' || $1 || '%' OR subject ILIKE '%' || $1 || '%' OR recipient_headers ILIKE '%' || $1 || '%')
      AND EXISTS (SELECT 1 FROM mail_messages m
        WHERE m.mail_account_id = unmatched_messages.mail_account_id AND m.message_id = unmatched_messages.message_key
          AND m.mail_expires_at > NOW())`;
    countSql = `SELECT COUNT(*)::int AS total FROM unmatched_messages ${where}`;
    rowsSql = `SELECT id, mail_account_id, sender, subject, mailbox_paths, recipient_headers, received_at
      FROM unmatched_messages ${where} ORDER BY received_at DESC, id DESC LIMIT $2 OFFSET $3`;
  } else if (resource === 'audit' || resource === 'security-audit') {
    const {from='',to='',result=''} = req.query;
    const valid = d => d==='' || (typeof d==='string' && /^\d{4}-\d\d-\d\d$/.test(d) &&
      Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d));
    if (!valid(from) || !valid(to) || (from && to && from>to) || !['','error','other'].includes(result)) {
      return res.status(400).json({error:'请检查日期范围和日志类别'});
    }
    params = [keyword,from || null,to || null,result];
    const securityWhere = resource === 'security-audit'
      ? `AND action ~ '(login|session|password|secret|totp|mail_account)'`
      : '';
    const where = `WHERE ($1 = '' OR actor ILIKE '%' || $1 || '%' OR action ILIKE '%' || $1 || '%' OR target ILIKE '%' || $1 || '%' OR detail ILIKE '%' || $1 || '%') ${securityWhere}
      AND ($2::date IS NULL OR created_at >= $2::date)
      AND ($3::date IS NULL OR created_at < $3::date + 1)
      AND ($4='' OR ($4='error')=(action ~ '(fail|error|denied|maintenance|rolled_back)' OR detail LIKE '%失败%' OR (actor LIKE 'api:%' AND (detail ~ '^[45][0-9]{2}$' OR detail LIKE '上游返回 HTTP%'))))`;
    countSql = `SELECT COUNT(*)::int AS total FROM audit_logs ${where}`;
    rowsSql = `SELECT actor, action, target, detail, created_at FROM audit_logs ${where}
      ORDER BY created_at DESC LIMIT $5 OFFSET $6`;
  } else {
    return res.status(404).json({ error: '后台列表不存在' });
  }

  const countResult = await pool.query(countSql, params);
  const total = Number(countResult.rows[0]?.total || 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const offset = (page - 1) * pageSize;
  const rowsResult = await pool.query(rowsSql, [...params, pageSize, offset]);
  res.json({
    rows: rowsResult.rows,
    pagination: { page, pageSize, total, totalPages }
  });
}));

app.get('/api/admin/search', ...adminApi(async (req, res) => {
  const keyword = String(req.query.keyword || '').trim().slice(0, 120);
  if (!keyword) return res.json({ results: [] });
  const [accounts, aliases, totps, messages] = await Promise.all([
    pool.query(`SELECT email AS title, provider AS detail FROM mail_accounts
      WHERE email ILIKE '%' || $1 || '%' OR provider ILIKE '%' || $1 || '%' ORDER BY id DESC LIMIT 3`, [keyword]),
    pool.query(`SELECT address AS title, label AS detail FROM aliases
      WHERE address ILIKE '%' || $1 || '%' OR label ILIKE '%' || $1 || '%' ORDER BY id DESC LIMIT 3`, [keyword]),
    pool.query(`SELECT COALESCE(NULLIF(issuer, ''), '未命名平台') AS title,
      COALESCE(NULLIF(account_name, ''), '无账号备注') AS detail,
      COALESCE(NULLIF(issuer, ''), NULLIF(account_name, ''), secret_hint) AS value
      FROM totp_entries WHERE issuer ILIKE '%' || $1 || '%' OR account_name ILIKE '%' || $1 || '%' OR secret_hint ILIKE '%' || $1 || '%'
      ORDER BY id DESC LIMIT 3`, [keyword]),
    pool.query(`SELECT COALESCE(NULLIF(mm.subject, ''), '无主题') AS title, mm.sender, a.address
      FROM mail_messages mm LEFT JOIN aliases a ON a.id = mm.alias_id
      WHERE mm.mail_expires_at > NOW() AND (mm.sender ILIKE '%' || $1 || '%' OR mm.subject ILIKE '%' || $1 || '%' OR a.address ILIKE '%' || $1 || '%')
      ORDER BY mm.received_at DESC LIMIT 3`, [keyword])
  ]);
  res.json({ results: [
    ...accounts.rows.map((row) => ({ section: 'mailboxes', icon: 'inbox', type: '母邮箱', title: row.title, detail: row.detail, value: row.title })),
    ...aliases.rows.map((row) => ({ section: 'aliases', icon: 'at-sign', type: '子邮箱', title: row.title, detail: row.detail || '无备注', value: row.title })),
    ...totps.rows.map((row) => ({ section: 'totp-entries', icon: 'fingerprint', type: '2FA', title: row.title, detail: row.detail, value: row.value })),
    ...messages.rows.map((row) => ({ section: 'messages', icon: 'mail', type: '邮件', title: row.title, detail: `${publicSenderName(row.sender)} · ${row.address || '未匹配'}`, value: keyword }))
  ].slice(0, 8) });
}));

app.post('/api/admin/mail-account/:id/sync', ...adminApi(async (req, res) => {
  const days = Number(req.body?.days || 0);
  if (!Number.isInteger(days) || days < 0 || days > (await settings()).retention) return res.status(400).json({ error: '补收范围超出保留期' });
  const result = await pool.query(
    `UPDATE mail_accounts SET next_retry_at = NULL, backfill_days = COALESCE(NULLIF($2, 0), backfill_days), sync_requested_at = NOW(), status = 'pending', updated_at = NOW()
     WHERE id = $1 AND enabled = TRUE AND provider<>'api' RETURNING email`,
    [req.params.id, days]
  );
  if (!result.rowCount) return res.status(404).json({ error: '母邮箱不存在或已停用' });
  await pool.query("UPDATE mail_import_items SET next_retry_at = NULL WHERE mail_account_id=$1 AND status='retry_wait'", [req.params.id]);
  await audit({ actor: `user:${req.admin.id}`, action: 'mail_sync_requested', target: result.rows[0].email, detail: days ? '补收天数 ' + days : '普通同步', ip: extractClientIp(req) });
  res.json({ ok: true });
}));

app.post('/api/admin/mail-accounts/import', ...adminApi(async (req, res) => {
  const requested = Array.isArray(req.body.accounts) ? req.body.accounts : [];
  if (!requested.length) return res.status(400).json({ error: '请至少提供一个邮箱账户' });
  if (requested.length > 10) return res.status(400).json({ error: '每次最多批量导入 10 个母邮箱' });

  const parsed = requested.map(parseImportAccount);
  const seen = new Set();
  const job = await transaction(async client => {
    const jobResult = await client.query(
      `INSERT INTO mail_import_jobs(admin_id, import_type, total_count, waiting_count, status)
       VALUES ($1, 'mail_accounts', $2, $2, 'queued') RETURNING *`,
      [req.admin.id, parsed.length]
    );
    const job = jobResult.rows[0];
    for (const item of parsed) {
      const duplicateInFile = !item.error && seen.has(item.email);
      if (!item.error) seen.add(item.email);
      const status = item.error ? 'format_error' : duplicateInFile ? 'duplicate' : 'waiting';
      const failureReason = item.error || (duplicateInFile ? 'CSV 中存在重复邮箱' : '');
      await createMailImportItem(client, job.id, item, status, failureReason);
    }
    await client.query(
      `UPDATE mail_import_jobs j SET
         waiting_count = s.waiting_count, failed_count = s.failed_count,
         status = CASE WHEN s.waiting_count > 0 THEN 'queued' ELSE 'failed' END,
         completed_at = CASE WHEN s.waiting_count = 0 THEN NOW() ELSE NULL END
       FROM (
         SELECT job_id,
           COUNT(*) FILTER (WHERE status = 'waiting')::int AS waiting_count,
           COUNT(*) FILTER (WHERE status IN ('format_error', 'duplicate'))::int AS failed_count
         FROM mail_import_items WHERE job_id = $1 GROUP BY job_id
       ) s WHERE j.id = s.job_id`,
      [job.id]
    );
    return job;
  });
  await audit({ actor: `user:${req.admin.id}`, action: 'mail_accounts_imported', target: String(job.id), detail: `requested=${parsed.length}`, ip: extractClientIp(req) });
  res.status(202).json({ ok: true, jobId: job.id, total: parsed.length });
}));

app.get('/api/admin/mail-import-jobs/:id', ...adminApi(async (req, res) => {
  const [jobResult, itemsResult] = await Promise.all([
    pool.query('SELECT * FROM mail_import_jobs WHERE id = $1 AND admin_id = $2', [req.params.id, req.admin.id]),
    pool.query(
      `SELECT id, email, provider, status, failure_reason, attempt_count, next_retry_at, completed_at
       FROM mail_import_items
       WHERE job_id = $1
         AND EXISTS (
           SELECT 1 FROM mail_import_jobs j
           WHERE j.id = mail_import_items.job_id AND j.admin_id = $2
         )
       ORDER BY id`,
      [req.params.id, req.admin.id]
    )
  ]);
  if (!jobResult.rowCount) return res.status(404).json({ error: '导入任务不存在' });
  res.json(importJobResponse(jobResult.rows[0], itemsResult.rows));
}));

app.post('/api/admin/mail-import-jobs/:id/retry', ...adminApi(async (req, res) => {
  const job = await pool.query('SELECT id FROM mail_import_jobs WHERE id = $1 AND admin_id = $2', [req.params.id, req.admin.id]);
  if (!job.rowCount) return res.status(404).json({ error: '导入任务不存在' });
  const result = await pool.query(
    `UPDATE mail_import_items SET status = 'waiting', failure_reason = NULL,
       attempt_count = 0, next_retry_at = NULL, completed_at = NULL
     WHERE job_id = $1 AND status IN ('login_failed', 'timeout', 'failed') RETURNING id`,
    [req.params.id]
  );
  if (!result.rowCount) return res.status(400).json({ error: '没有可重试的失败项' });
  await pool.query(
    `UPDATE mail_import_jobs SET status = 'queued', waiting_count = $1,
     failed_count = GREATEST(0, failed_count - $1), completed_at = NULL WHERE id = $2`,
    [result.rowCount, req.params.id]
  );
  await audit({ actor: `user:${req.admin.id}`, action: 'mail_import_retried', target: String(req.params.id), detail: String(result.rowCount), ip: extractClientIp(req) });
  res.json({ ok: true, retried: result.rowCount });
}));

app.get('/api/admin/mailbox-tree', ...adminApi(async (req, res) => {
  const keyword = String(req.query.keyword || '').trim().toLowerCase().slice(0, 120);
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.max(1, Math.min(50, Number.parseInt(req.query.limit, 10) || 20));
  const offset = (page - 1) * limit;
  const result = await pool.query(
    `SELECT m.id, m.email, m.provider, m.enabled, m.verification_status, m.sync_status,
       m.last_error, m.last_synced_at,
       COUNT(DISTINCT a.id)::int AS alias_count,
       COUNT(DISTINCT mm.id)::int AS message_count
     FROM mail_accounts m
     LEFT JOIN aliases a ON a.mail_account_id = m.id
     LEFT JOIN mail_messages mm ON mm.mail_account_id = m.id AND mm.mail_expires_at > NOW()
     WHERE ($1 = '' OR LOWER(m.email) LIKE '%' || $1 || '%')
     GROUP BY m.id ORDER BY m.id DESC LIMIT $2 OFFSET $3`,
    [keyword, limit, offset]
  );
  res.json({ accounts: result.rows, pagination: { page, limit, hasMore: result.rows.length === limit } });
}));

app.get('/api/admin/messages', ...adminApi(async (req, res) => {
  const accountId = Number.parseInt(req.query.mailAccountId, 10) || null;
  const aliasId = Number.parseInt(req.query.aliasId, 10) || null;
  const keyword = String(req.query.keyword || '').trim().slice(0, 120);
  const codeOnly = req.query.status === 'code';
  const limit = Math.max(1, Math.min(50, Number.parseInt(req.query.limit, 10) || 40));
  let cursorDate = null;
  let cursorId = null;
  if (req.query.cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(String(req.query.cursor), 'base64url').toString('utf8'));
      cursorDate = decoded.receivedAt;
      cursorId = Number(decoded.id);
    } catch (_error) {
      return res.status(400).json({ error: '邮件游标无效' });
    }
  }
  const result = await pool.query(
    `SELECT mm.id, mm.alias_id, a.address, mm.sender, mm.subject, mm.body_preview, mm.mailbox_paths,
       mm.received_at
     FROM mail_messages mm
     LEFT JOIN aliases a ON a.id = mm.alias_id
     WHERE mm.mail_expires_at > NOW()
       AND ($1::bigint IS NULL OR mm.mail_account_id = $1)
       AND ($2::bigint IS NULL OR mm.alias_id = $2)
       AND ($3 = '' OR mm.sender ILIKE '%' || $3 || '%' OR mm.subject ILIKE '%' || $3 || '%'
            OR a.address ILIKE '%' || $3 || '%'
            OR array_to_string(mm.mailbox_paths, ', ') ILIKE '%' || $3 || '%')
       AND ($4::boolean = FALSE OR mm.code_encrypted IS NOT NULL)
       AND ($5::timestamptz IS NULL OR (mm.received_at, mm.id) < ($5::timestamptz, $6::bigint))
     ORDER BY mm.received_at DESC, mm.id DESC LIMIT $7`,
    [accountId, aliasId, keyword, codeOnly, cursorDate, cursorId, limit + 1]
  );
  const hasMore = result.rows.length > limit;
  const rows = result.rows.slice(0, limit);
  const last = rows[rows.length - 1];
  res.json({
    messages: rows.map((row) => ({
      id: row.id,
      folders: Array.isArray(row.mailbox_paths) ? row.mailbox_paths : [],
      mailbox: row.address || '未归类邮箱',
      sender: row.sender,
      subject: row.subject,
      bodyPreview: row.body_preview,
      receivedAt: row.received_at
    })),
    nextCursor: hasMore && last
      ? Buffer.from(JSON.stringify({ receivedAt: last.received_at, id: last.id })).toString('base64url')
      : null
  });
}));

app.get('/api/admin/messages/:id', ...adminApi(async (req, res) => {
  const result = await pool.query(
    `SELECT mm.id, a.address, mm.sender, mm.recipients_encrypted, mm.subject, mm.mailbox_paths,
       mm.body_text_encrypted, mm.truncated, mm.received_at
     FROM mail_messages mm LEFT JOIN aliases a ON a.id = mm.alias_id
     WHERE mm.id = $1 AND mm.mail_expires_at > NOW()`,
    [req.params.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: '邮件不存在或已过期' });
  const row = result.rows[0];
  await audit({ actor: `user:${req.admin.id}`, action: 'admin_message_opened', target: String(row.id), ip: extractClientIp(req) });
  res.json({ message: adminMailMessageResponse(row) });
}));

app.delete('/api/admin/sessions/:id', ...adminApi(async (req, res) => {
  const result = await pool.query(
    'DELETE FROM sessions WHERE session_id = $1 AND user_id = $2 AND id_hash <> $3 RETURNING session_id',
    [req.params.id, req.admin.id, digest(req.sessionToken)]
  );
  if (!result.rowCount) return res.status(404).json({ error: '会话不存在或不能撤销当前会话' });
  await audit({ actor: `user:${req.admin.id}`, action: 'session_revoked', target: String(result.rows[0].session_id), ip: extractClientIp(req) });
  res.json({ ok: true });
}));

app.post('/api/admin/sessions/revoke-others', ...adminApi(async (req, res) => {
  const result = await pool.query(
    'DELETE FROM sessions WHERE user_id = $1 AND id_hash <> $2',
    [req.admin.id, digest(req.sessionToken)]
  );
  await audit({ actor: `user:${req.admin.id}`, action: 'other_sessions_revoked', detail: String(result.rowCount), ip: extractClientIp(req) });
  res.json({ ok: true, revoked: result.rowCount });
}));

app.post('/api/admin/mail-account', ...adminApi(async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const appPassword = String(req.body.appPassword || '').trim();
  const config = mailAccountConfig(req.body);
  if (!validEmail(email) || appPassword.length < 8) {
    return res.status(400).json({ error: '请填写有效的邮箱和授权密码' });
  }
  if ((await pool.query('SELECT id FROM mail_accounts WHERE email=$1', [email])).rowCount) {
    return res.status(409).json({ error: '该母邮箱已存在，更新授权请使用编辑入口' });
  }
  await testImap({ email, password: appPassword, ...config });
  const result = await pool.query(
    `INSERT INTO mail_accounts(email, provider, app_password_encrypted, host, port, secure, status, last_error)
     VALUES ($1, $2, $3, $4, $5, $6, 'connected', NULL)
     RETURNING id, email, provider`,
    [email, config.provider, encrypt(appPassword), config.host, config.port, config.secure]
  );
  await audit({ actor: `user:${req.admin.id}`, action: 'mail_account_saved', target: email, ip: extractClientIp(req) });
  res.json({ ok: true, account: result.rows[0] });
}));

app.patch('/api/admin/mail-account/:id', ...adminApi(async (req, res) => {
  const current = await pool.query('SELECT * FROM mail_accounts WHERE id = $1', [req.params.id]);
  if (!current.rowCount) return res.status(404).json({ error: '母邮箱不存在' });
  const email = normalizeEmail(req.body.email);
  if(current.rows[0].provider==='api') return res.status(409).json({error:'请在第三方 API 接入中编辑'});
  const config = mailAccountConfig(req.body, current.rows[0]);
  const suppliedPassword = String(req.body.appPassword || '').trim();
  if ((current.rows[0].pending_auth || current.rows[0].oauth_refresh) && !suppliedPassword) return res.status(400).json({error:'请先填写授权密码或使用 Microsoft 授权'});
  if (suppliedPassword && suppliedPassword.length < 8) {
    return res.status(400).json({ error: '邮箱授权密码至少需要 8 个字符' });
  }
  if (config.provider !== current.rows[0].provider || email !== current.rows[0].email) {
    return res.status(409).json({ error: '更换地址或服务商请单独添加新母邮箱，保留原邮箱和同步记录' });
  }
  const appPassword = suppliedPassword || decrypt(current.rows[0].app_password_encrypted);
  await testImap({ email, password: appPassword, ...config });
  const result = await pool.query(
    `UPDATE mail_accounts SET host = $1, port = $2, secure = $3,
       pending_auth = FALSE, oauth_refresh=NULL, oauth_access=NULL, oauth_expires=NULL,
       app_password_encrypted = COALESCE($4, app_password_encrypted), status = 'connected', last_error = NULL,
       next_retry_at = NULL, sync_requested_at = NOW(), updated_at = NOW() WHERE id = $5 RETURNING id, email, provider`,
    [config.host, config.port, config.secure, suppliedPassword ? encrypt(suppliedPassword) : null, req.params.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: '母邮箱不存在' });
  await pool.query(`UPDATE mail_import_items SET next_retry_at = NULL WHERE mail_account_id=$1 AND status='retry_wait'`, [req.params.id]);
  await audit({ actor: `user:${req.admin.id}`, action: 'mail_account_edited', target: result.rows[0].email, ip: extractClientIp(req) });
  res.json({ ok: true, account: result.rows[0] });
}));

app.post('/api/admin/mail-account/:id/secrets', ...adminApi(async (req, res) => {
  const ip = extractClientIp(req);
  const limit = rateLimit(`admin-mail-secret:${req.admin.id}:${ip}`, 10, 15 * 60 * 1000);
  if (!limit.allowed) return res.status(429).json({ error: '敏感信息查看过于频繁，请稍后再试' });

  const result = await pool.query(
    `SELECT email, provider, host, port, app_password_encrypted
     FROM mail_accounts WHERE id = $1`,
    [req.params.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: '母邮箱不存在' });
  const account = result.rows[0];
  if (!account.app_password_encrypted) return res.status(409).json({error:'当前记录未保存授权密码'});
  await audit({ actor: `user:${req.admin.id}`, action: 'mail_account_secret_revealed', target: account.email, ip });
  res.json({
    email: account.email,
    provider: account.provider,
    host: account.host,
    port: account.port,
    appPassword: decrypt(account.app_password_encrypted)
  });
}));

app.post('/api/admin/mail-account/:id/toggle', ...adminApi(async (req, res) => {
  const result = await pool.query('UPDATE mail_accounts SET enabled = NOT enabled, updated_at = NOW() WHERE id = $1 AND NOT pending_auth RETURNING email, enabled', [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: '母邮箱不存在' });
  await audit({ actor: `user:${req.admin.id}`, action: 'mail_account_toggled', target: result.rows[0].email, ip: extractClientIp(req) });
  res.json({ ok: true });
}));

app.delete('/api/admin/mail-account/:id', ...adminApi(async (req, res) => {
  const result = await pool.query('DELETE FROM mail_accounts WHERE id = $1 RETURNING email', [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: '母邮箱不存在' });
  await audit({ actor: `user:${req.admin.id}`, action: 'mail_account_deleted', target: result.rows[0].email, ip: extractClientIp(req) });
  res.json({ ok: true });
}));

app.post('/api/admin/aliases', ...adminApi(async (req, res) => {
  const address = normalizeEmail(req.body.address);
  const label = String(req.body.label || '').trim().slice(0, 80);
  const accountId = Number(req.body.mailAccountId);
  const expiresAt = expiryDate(req.body.expiry ?? (req.body.expiresDays
    ? {unit:'days',value:Number(req.body.expiresDays)} : {unit:'never'}));
  if (!validEmail(address) || !Number.isSafeInteger(accountId) || accountId < 1 || expiresAt === undefined) return res.status(400).json({ error: '请填写有效的子邮箱' });
  const created = await createAlias(pool, accountId, address, label, { expiresAt });
  if (!created) return res.status(409).json({ error: '该子邮箱已经存在' });
  await audit({ actor: `user:${req.admin.id}`, action: 'alias_created', target: address, ip: extractClientIp(req) });
  res.status(201).json({ ok: true, ...created });
}));

app.patch('/api/admin/aliases/:id', ...adminApi(async (req, res) => {
  const address = normalizeEmail(req.body.address);
  const label = String(req.body.label || '').trim().slice(0, 80);
  const accountId = Number(req.body.mailAccountId);
  const term = req.body.expiry ?? {unit:req.body.expiryMode || 'keep',value:Number(req.body.expiresDays || 30)};
  const keep = term.unit === 'keep';
  const expiresAt = keep ? null : expiryDate(term);
  if (!validEmail(address) || !Number.isSafeInteger(accountId) || expiresAt === undefined) {
    return res.status(400).json({ error: '请填写有效的子邮箱配置' });
  }
  const result = await transaction(async db => {
    const { rows: [old] } = await db.query('SELECT * FROM aliases WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!old) return null;
    const changed = old.address !== address || Number(old.mail_account_id) !== accountId;
    if (changed && req.body.confirmRebind !== true) return { confirm: true };
    if (changed) {
      await db.query('UPDATE mail_messages SET assignment_locked = TRUE, alias_id = NULL WHERE alias_id = $1', [old.id]);
      await db.query('DELETE FROM verification_messages WHERE alias_id = $1', [old.id]);
      const token = 'cv_' + randomToken(24);
      await db.query(
        `UPDATE aliases SET mail_account_id = $1, address = $2, token_digest = $3, token_encrypted = $4,
         code_link_digest = NULL, code_link_encrypted = NULL, code_link_revision = code_link_revision + 1,
         token_hint = $5, key_version = key_version + 1, exported_at = NULL, distributed_at = NULL, distribution_note = '', bound_since = NOW()
         WHERE id = $6`, [accountId, address, digest(token), encrypt(token), token.slice(-6), old.id]);
    }
    const updated = await db.query(
      `UPDATE aliases SET label = $1, token_expires_at = CASE WHEN $2 THEN token_expires_at ELSE $3::timestamptz END,
        updated_at = NOW() WHERE id = $4 RETURNING id, address`, [label, keep, expiresAt, old.id]);
    return { alias: updated.rows[0], changed, previous: old.mail_account_id + '/' + old.address };
  });
  if (!result) return res.status(404).json({ error: '子邮箱不存在' });
  if (result.confirm) return res.status(409).json({ error: '请确认更换绑定，原查询密钥会立即失效' });
  await audit({ actor: 'user:' + req.admin.id, action: result.changed ? 'alias_rebound' : 'alias_edited',
    target: address, detail: result.changed ? result.previous + ' → ' + accountId + '/' + address : '', ip: extractClientIp(req) });
  res.json({ ok: true, alias: result.alias });
}));

app.get('/api/admin/aliases/export', ...adminApi(async (req, res) => {
  const mode = String(req.query.mode || 'new').trim().toLowerCase();
  if (!['new', 'all', 'undistributed'].includes(mode)) return res.status(400).json({ error: '导出方式无效' });
  return prepareAliasFile(req, res, mode);
}));

// Bind selection to the version shown in the list. A stale selection must never
// copy, export or mark a replacement key after a reset or rebind.
function aliasSelection(body) {
  const items = body?.items;
  if (!Array.isArray(items) || !items.length || items.length > 500 ||
      !items.every(x => Number.isSafeInteger(x?.id) && x.id > 0 &&
        Number.isInteger(x.version) && x.version > 0 && x.version <= 2147483647)) return null;
  const ids = items.map(x => x.id);
  if (new Set(ids).size !== ids.length) return null;
  return {ids, versions: items.map(x => x.version)};
}

app.post('/api/admin/aliases/export/selected', ...adminApi(async (req, res) => {
  const selection = aliasSelection(req.body);
  if (!selection) return res.status(400).json({error:'请选择 1 至 500 个不同的子邮箱'});
  return prepareAliasFile(req, res, 'selected', selection);
}));

app.post('/api/admin/aliases/copy', ...adminApi(async (req, res) => {
  const selection = aliasSelection(req.body);
  if (!selection) return res.status(400).json({error:'请选择 1 至 500 个不同的子邮箱'});
  const ip = extractClientIp(req);
  if (!rateLimit(`alias-copy:${req.admin.id}:${ip}`, 60, 60000).allowed) {
    return res.status(429).json({error:'复制过于频繁，请稍后重试'});
  }
  return prepareAliasFile(req, res, 'copy', selection);
}));

app.post('/api/admin/aliases/distribution', ...adminApi(async (req, res) => {
  const selection = aliasSelection(req.body);
  const {distributed, note} = req.body || {};
  if (!selection || typeof distributed !== 'boolean' ||
      (note !== undefined && (typeof note !== 'string' || note.length > 160))) {
    return res.status(400).json({error:'请选择 1 至 500 个不同的子邮箱，分发备注最多 160 个字符'});
  }
  const count = await transaction(async db => {
    const {rows} = await db.query(
      `SELECT a.id FROM aliases a JOIN unnest($1::bigint[], $2::int[]) AS s(id,version)
       ON a.id=s.id AND a.key_version=s.version ORDER BY a.id FOR UPDATE OF a`,
      [selection.ids,selection.versions]);
    if (rows.length !== selection.ids.length) return null;
    await db.query(
      `UPDATE aliases SET distributed_at=CASE WHEN $2 THEN COALESCE(distributed_at,NOW()) ELSE NULL END,
        distribution_note=CASE WHEN $2 THEN COALESCE($3,distribution_note) ELSE '' END,
        updated_at=NOW() WHERE id=ANY($1::bigint[])`,
      [selection.ids, distributed, note?.trim() ?? null]);
    await audit({actor:'user:'+req.admin.id, action:distributed?'aliases_distributed':'aliases_undistributed',
      target:selection.ids.join(','),detail:'共 '+rows.length+' 个子邮箱',ip:extractClientIp(req)}, db);
    return rows.length;
  });
  if (count === null) return res.status(409).json({error:'所选邮箱或密钥已变化，请刷新后重新选择'});
  res.json({count});
}));

async function prepareAliasFile(req, res, mode, selection) {
  const result = await pool.query(
    `SELECT a.id, a.address, a.token_encrypted, a.key_version, a.enabled, a.token_expires_at
     FROM aliases a JOIN mail_accounts m ON m.id = a.mail_account_id
     LEFT JOIN unnest($2::bigint[], $3::int[]) WITH ORDINALITY AS s(id,version,position)
       ON a.id=s.id AND a.key_version=s.version
     WHERE $1 = 'all' OR ($1 = 'new' AND a.exported_at IS NULL)
        OR ($1 = 'undistributed' AND a.distributed_at IS NULL)
        OR ($1 IN ('selected','copy') AND s.id IS NOT NULL)
     ORDER BY s.position, m.email, a.address`,
    [mode, selection?.ids || [], selection?.versions || []]
  );
  if (selection && result.rows.length !== selection.ids.length) {
    return res.status(409).json({error:'所选邮箱或密钥已变化，请刷新后重新选择'});
  }
  const now = new Date();
  const disabled = result.rows.filter(row => !row.enabled).length;
  const expired = result.rows.filter(row => row.token_expires_at && row.token_expires_at <= now).length;
  if (mode === 'copy' && (disabled || expired)) {
    return res.status(409).json({error:'存在已停用或已过期的密钥，请先启用或续期，或仅复制邮箱地址'});
  }
  const aliases = [];
  let skipped = 0;
  for (const row of result.rows) {
    if (!row.token_encrypted) {
      skipped += 1;
      continue;
    }
    try {
      aliases.push({ id: row.id, version: row.key_version, address: row.address, token: decrypt(row.token_encrypted) });
    } catch (_error) {
      skipped += 1;
    }
  }
  let exportToken = '';
  if (mode !== 'copy' && aliases.length) {
    exportToken = randomToken(24);
    await pool.query(
      `INSERT INTO alias_export_batches(id_hash, admin_id, alias_ids, key_versions, expires_at)
       VALUES ($1, $2, $3::bigint[], $4::int[], NOW() + INTERVAL '30 minutes')`,
      [digest(exportToken), req.admin.id, aliases.map((row) => row.id), aliases.map((row) => row.version)]
    );
  }
  await audit({
    actor: `user:${req.admin.id}`,
    action: mode === 'copy' ? 'aliases_copy_requested' : 'aliases_export_prepared',
    detail: mode === 'copy'
      ? `请求复制 ${selection.ids.length} 条${skipped ? '，存在不可恢复的密钥，未复制' : ''}`
      : `mode=${mode};exported=${aliases.length};skipped=${skipped}`,
    ip: extractClientIp(req)
  });
  if (mode === 'copy' && skipped) return res.status(409).json({error:'所选邮箱中有无法恢复的旧密钥，请取消勾选或重置密钥'});
  res.json({ aliases: aliases.map(({ address, token }) => ({ address, token })), skipped, mode, exportToken, disabled, expired });
}

app.post('/api/admin/aliases/export/confirm', ...adminApi(async (req, res) => {
  const exportToken = String(req.body.exportToken || '').trim();
  const suppliedIds = Array.isArray(req.body.aliasIds)
    ? [...new Set(req.body.aliasIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))]
    : [];
  if (!exportToken && !suppliedIds.length) return res.status(400).json({ error: '没有需要确认的导出记录' });
  if (suppliedIds.length > 100) return res.status(400).json({ error: '一次最多确认 100 个邮箱' });

  const updated = await transaction(async client => {
    let aliasIds = suppliedIds;
    let versions = null;
    if (exportToken) {
      const batch = await client.query(
        `SELECT alias_ids, key_versions FROM alias_export_batches
         WHERE id_hash = $1 AND admin_id = $2 AND expires_at > NOW()
         FOR UPDATE`,
        [digest(exportToken), req.admin.id]
      );
      if (!batch.rowCount) return null;
      aliasIds = batch.rows[0].alias_ids;
      versions = batch.rows[0].key_versions;
    }
    const updated = await client.query(
      `UPDATE aliases SET exported_at = NOW()
       FROM unnest($1::bigint[], $2::integer[]) AS batch(alias_id, version)
       WHERE id = batch.alias_id AND key_version = COALESCE(batch.version, 1) AND exported_at IS NULL
       RETURNING id`,
      [aliasIds, versions]
    );
    if (exportToken) {
      await client.query(
        'UPDATE alias_export_batches SET confirmed_at = COALESCE(confirmed_at, NOW()) WHERE id_hash = $1',
        [digest(exportToken)]
      );
    }

    return updated;
  });
  if (!updated) return res.status(400).json({ error: '导出确认已过期，请重新导出' });
  await audit({ actor: `user:${req.admin.id}`, action: 'aliases_exported', detail: `exported=${updated.rowCount};skipped=0`, ip: extractClientIp(req) });
  res.json({ ok: true, confirmed: updated.rowCount });
}));

app.post('/api/admin/aliases/import', ...adminApi(async (req, res) => {
  const accountId = Number(req.body.mailAccountId);
  const requested = Array.isArray(req.body.aliases) ? req.body.aliases : [];
  const account = await pool.query('SELECT id, email FROM mail_accounts WHERE id = $1', [accountId]);
  if (!account.rowCount) return res.status(400).json({ error: '请选择有效的母邮箱' });
  if (!requested.length) return res.status(400).json({ error: '请提供至少一个子邮箱' });
  if (requested.length > 100) return res.status(400).json({ error: '每次最多批量导入 100 个邮箱' });

  const created = [];
  const skipped = [];
  for (const item of requested) {
    const address = normalizeEmail(typeof item === 'string' ? item : item.address);
    const label = String(typeof item === 'string' ? '' : item.label || '').trim().slice(0, 80);
    if (!validEmail(address)) {
      skipped.push({ address, reason: '邮箱格式无效' });
      continue;
    }
    const entry = await createAlias(pool, accountId, address, label);
    if (entry) created.push({ ...entry.alias, token: entry.token });
    else skipped.push({ address, reason: '子邮箱已存在' });
  }
  await audit({ actor: `user:${req.admin.id}`, action: 'aliases_imported', target: account.rows[0].email, detail: `created=${created.length};skipped=${skipped.length}`, ip: extractClientIp(req) });
  res.status(201).json({ ok: true, created, skipped });
}));

app.post('/api/admin/aliases/:id/regenerate', ...adminApi(async (req, res) => {
  const token = `cv_${randomToken(24)}`;
  const result = await pool.query(
    `UPDATE aliases SET token_digest = $1, token_encrypted = $2, token_hint = $3,
     code_link_digest = NULL, code_link_encrypted = NULL, code_link_revision = code_link_revision + 1,
     key_version = key_version + 1, exported_at = NULL, distributed_at = NULL, distribution_note = '', updated_at = NOW()
     WHERE id = $4 AND (token_expires_at IS NULL OR token_expires_at > NOW()) RETURNING address`,
    [digest(token), encrypt(token), token.slice(-6), req.params.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: '子邮箱不存在或已过期，请先编辑有效期' });
  await audit({ actor: `user:${req.admin.id}`, action: 'alias_token_regenerated', target: result.rows[0].address, ip: extractClientIp(req) });
  res.json({ ok: true, token });
}));

app.post('/api/admin/aliases/:id/toggle', ...adminApi(async (req, res) => {
  const result = await pool.query('UPDATE aliases SET enabled = NOT enabled, updated_at = NOW() WHERE id = $1 RETURNING address, enabled', [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: '子邮箱不存在' });
  await audit({ actor: `user:${req.admin.id}`, action: 'alias_toggled', target: result.rows[0].address, ip: extractClientIp(req) });
  res.json({ ok: true });
}));

app.post('/api/admin/aliases/:id/secrets', ...adminApi(async (req, res) => {
  const ip = extractClientIp(req);
  const limit = rateLimit(`admin-secret:${req.admin.id}:${ip}`, 10, 15 * 60 * 1000);
  if (!limit.allowed) return res.status(429).json({ error: '敏感信息查看过于频繁，请稍后再试' });

  const result = await pool.query(
    `SELECT address, token_encrypted FROM aliases WHERE id = $1`,
    [req.params.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: '子邮箱不存在' });
  const alias = result.rows[0];
  await audit({ actor: `user:${req.admin.id}`, action: 'alias_secrets_revealed', target: alias.address, ip });
  res.json({
    address: alias.address,
    queryToken: decrypt(alias.token_encrypted),
    queryTokenRecoverable: Boolean(alias.token_encrypted)
  });
}));

app.post('/api/admin/totp-entries/:id/secrets', ...adminApi(async (req, res) => {
  const ip = extractClientIp(req);
  const limit = rateLimit(`admin-totp-secret:${req.admin.id}:${ip}`, 10, 15 * 60 * 1000);
  if (!limit.allowed) return res.status(429).json({ error: '敏感信息查看过于频繁，请稍后再试' });

  const result = await pool.query(
    `SELECT id, secret_encrypted, issuer, account_name, legacy_alias_address
     FROM totp_entries WHERE id = $1`,
    [req.params.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: '2FA 记录不存在' });
  const entry = result.rows[0];
  const secret = decrypt(entry.secret_encrypted);
  await audit({ actor: `user:${req.admin.id}`, action: 'totp_secret_revealed', target: String(entry.id), ip });
  res.json({
    ...totpEntryResponse(entry, secret),
    secret,
    legacyAliasAddress: entry.legacy_alias_address || ''
  });
}));

app.patch('/api/admin/totp-entries/:id', ...adminApi(async (req, res) => {
  const issuer = String(req.body.issuer || '').trim().slice(0, 120);
  const accountName = String(req.body.accountName || '').trim().slice(0, 160);
  const result = await pool.query(
    `UPDATE totp_entries SET issuer = $1, account_name = $2, updated_at = NOW()
     WHERE id = $3 RETURNING id`,
    [issuer, accountName, req.params.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: '2FA 记录不存在' });
  await audit({ actor: `user:${req.admin.id}`, action: 'totp_entry_edited', target: String(result.rows[0].id), ip: extractClientIp(req) });
  res.json({ ok: true });
}));

app.delete('/api/admin/totp-entries/:id', ...adminApi(async (req, res) => {
  const result = await pool.query('DELETE FROM totp_entries WHERE id = $1 RETURNING id', [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: '2FA 记录不存在' });
  await audit({ actor: `user:${req.admin.id}`, action: 'totp_entry_deleted', target: String(result.rows[0].id), ip: extractClientIp(req) });
  res.json({ ok: true });
}));

app.delete('/api/admin/aliases/:id', ...adminApi(async (req, res) => {
  const result = await pool.query('DELETE FROM aliases WHERE id = $1 RETURNING address', [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: '子邮箱不存在' });
  await audit({ actor: `user:${req.admin.id}`, action: 'alias_deleted', target: result.rows[0].address, ip: extractClientIp(req) });
  res.json({ ok: true });
}));

app.post('/api/admin/totp/setup', ...adminApi(async (req, res) => {
  if (req.admin.totp_secret_encrypted) return res.status(409).json({ error: 'TOTP 已启用' });
  const secret = authenticator.generateSecret();
  const uri = authenticator.keyuri(req.admin.email, 'iCloud Code Vault', secret);
  const qrDataUrl = await QRCode.toDataURL(uri, { margin: 1, width: 220 });
  res.json({ secret, qrDataUrl });
}));

app.post('/api/admin/totp/enable', ...adminApi(async (req, res) => {
  const secret = String(req.body.secret || '');
  const code = String(req.body.code || '');
  if (!secret || !authenticator.check(code, secret)) return res.status(400).json({ error: '动态验证码不正确' });
  await pool.query('UPDATE users SET totp_secret_encrypted = $1, updated_at = NOW() WHERE id = $2', [encrypt(secret), req.admin.id]);
  await audit({ actor: `user:${req.admin.id}`, action: 'totp_enabled', ip: extractClientIp(req) });
  res.json({ ok: true });
}));

app.post('/api/admin/password', ...adminApi(async (req, res) => {
  const currentPassword = String(req.body.currentPassword || '');
  const newPassword = String(req.body.newPassword || '');
  if (newPassword.length < 8) return res.status(400).json({ error: '新密码至少需要 8 个字符' });
  const result = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.admin.id]);
  if (!(await verifyPassword(currentPassword, result.rows[0].password_hash))) return res.status(401).json({ error: '当前密码不正确' });
  await pool.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [await hashPassword(newPassword), req.admin.id]);
  await pool.query('DELETE FROM sessions WHERE user_id = $1 AND id_hash <> $2', [req.admin.id, digest(req.sessionToken)]);
  await audit({ actor: `user:${req.admin.id}`, action: 'password_changed', ip: extractClientIp(req) });
  res.json({ ok: true });
}));

app.post('/api/admin/logout', ...adminApi(async (req, res) => {
  await pool.query('DELETE FROM sessions WHERE id_hash = $1', [digest(req.sessionToken)]);
  res.setHeader('Set-Cookie', 'cv_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
  res.json({ ok: true, loginPath: req.admin.login_path });
}));

app.get('/microsoft-callback',adminNetwork,(_req,res) => {
  noStore(res);
  res.sendFile(path.join(__dirname,'..','public','microsoft.html'));
});
require('./microsoft').registerMicrosoft(app, adminApi, testImap);
require('./code-links').registerCodeLinks(app, {adminApi,aliasSelection,noStore,rateLimit});
registerOperations(app, adminApi);
require('./reconciliation').registerReconciliation(app, adminApi);
require('./integrations').registerIntegrations(app, adminApi);
registerLoginEntry(app, adminApi, adminNetwork, async (req,res)=>{
  noStore(res);
  res.vary('Cookie');
  const page = await readAdminSession(req) ? 'login.html' : 'admin.html';
  res.sendFile(path.join(__dirname, '..', 'public', page));
});

app.use((error, req, res, _next) => {
  if (error.code === 'BATCH_BUSY') {
    noStore(res);
    return res.set('Retry-After','1').status(503).json({error:'查询繁忙，请稍后重试'});
  }
  if (res.headersSent) return _next(error);
  console.error('Request failed', req.method, req.route?.path, error.code || error.name);
  noStore(res);
  if (error.code === '22P02' || error.code === '22003' || error.type === 'entity.parse.failed') {
    return res.status(400).json({ error: '请求参数格式无效' });
  }
  if (error.code === '23505') {
    const message = error.constraint === 'mail_accounts_email_key'
      ? '该母邮箱已经存在'
      : error.constraint === 'aliases_address_key'
        ? '该子邮箱已经存在'
        : '相同记录已经存在';
    return res.status(409).json({ error: message });
  }
  if (error.code === '23503') {
    return res.status(400).json({ error: '关联的母邮箱不存在或已被删除' });
  }
  if (error.message === 'UNSUPPORTED_MAIL_PROVIDER') {
    return res.status(400).json({ error: '目前只支持 iCloud、Gmail 和 Outlook 邮箱' });
  }
  const known = /authentication|login|credentials/i.test(error.message || '');
  res.status(known ? 400 : 500).json({ error: known ? '邮箱 IMAP 登录失败，请检查邮箱、授权密码以及服务商是否允许 IMAP 登录' : '服务器处理失败' });
});

async function start() {
  await initDatabase();
  await ensureAdmin();
  await cleanExpired();
  codeWatch.listen();
  setInterval(() => cleanExpired().catch(console.error), 60 * 60 * 1000).unref();
  setInterval(() => {
    const now = Date.now();
    for (const [key, value] of rateBuckets) if (value.resetAt <= now) rateBuckets.delete(key);
  }, 10 * 60 * 1000).unref();
  const server = app.listen(port, '0.0.0.0', 4096, () => console.log(`Web server listening on port ${port}`));
  // Reuse HTTP connections across the 15 s refresh and 22 s notification cycles.
  server.keepAliveTimeout = 30000;
}

module.exports = app;
if (require.main === module) start().catch((error) => {
  console.error(error);
  process.exit(1);
});
