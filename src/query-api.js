'use strict';

const { pool, decrypt, digest, normalizeEmail, validEmail } = require('./lib');
const { settings } = require('./operations');
const { searchBody, parsePublicCursor, makePublicCursor } = require('./search');

const invalid = error => [400, { error }];
const missing = [404, { error: '记录不存在' }];
const denied = [403, { error: '邮箱不在授权范围内' }];
const idPattern = /^[1-9]\d{0,17}$/;
const active = 'a.enabled AND (a.token_expires_at IS NULL OR a.token_expires_at > NOW())';
const inScope = `(($1='aliases' AND a.id=ANY($2::bigint[]))
  OR ($1='accounts' AND a.mail_account_id=ANY($2::bigint[])) OR $1='all')`;
const readable = `${active} AND ($1<>'aliases' OR a.bound_since IS NULL OR a.bound_since <= $3::timestamptz)`;
const scopeArgs = key => [key.scope_type, key.scope, key.created_at];

function mailboxRef(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : '';
  if (typeof value !== 'string' || value.length > 254) return '';
  const ref = normalizeEmail(value);
  return idPattern.test(ref) || validEmail(ref) ? ref : '';
}

function integer(value, fallback, min, max) {
  if (value === undefined) return fallback;
  if (!['string','number'].includes(typeof value) || !/^\d+$/.test(String(value))) return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

async function listAddresses(req, key) {
  const limit = integer(req.query.limit,50,1,50);
  const offset = integer(req.query.offset,0,0,1000000);
  if (!limit || offset === null) return invalid('分页参数无效');
  const { rows } = await pool.query(
    `SELECT a.id,a.address FROM aliases a WHERE ${inScope} AND ${readable}
     ORDER BY a.id LIMIT $4 OFFSET $5`, [...scopeArgs(key),limit+1,offset]);
  return [200,{items:rows.slice(0,limit),nextOffset:rows.length > limit ? offset+limit : null}];
}

function requestRefs(req,batch) {
  const values = batch ? req.body?.aliases : [req.params.alias];
  if (!Array.isArray(values) || !values.length || values.length > 50) return invalid('每次请指定 1 至 50 个子邮箱');
  const refs = values.map(mailboxRef);
  if (refs.includes('')) return invalid('请使用子邮箱编号或完整地址');
  return [200,refs];
}

async function resolveAliases(refs, key, includeKeys = false) {
  const params = [...scopeArgs(key), refs.filter(ref => idPattern.test(ref)), refs];
  // Only the dedicated key endpoints read secrets. Check the grant revision and
  // the mailbox binding in the same snapshot as the encrypted key.
  const secrets = includeKeys ? `, CASE WHEN ${readable} THEN a.token_encrypted END AS encrypted,
    CASE WHEN ${readable} THEN a.token_digest END AS expected_digest` : '';
  const currentGrant = includeKeys ? `AND EXISTS (
    SELECT 1 FROM api_keys k JOIN api_modules m ON m.kind=k.kind
    WHERE k.id=$6 AND k.revision=$7 AND k.kind='query' AND 'aliasKey'=ANY(k.permissions)
      AND m.enabled AND NOT k.paused AND (k.expires_at IS NULL OR k.expires_at>NOW()))` : '';
  if (includeKeys) params.push(key.id,key.revision);
  const { rows } = await pool.query(
    `SELECT a.id, a.address, a.key_version, (${readable}) AS active ${secrets} FROM aliases a
     WHERE ${inScope} AND (a.id=ANY($4::bigint[]) OR a.address=ANY($5::text[])) ${currentGrant}`, params);
  const map = new Map();
  for (const row of rows) {
    map.set(String(row.id), row);
    map.set(normalizeEmail(row.address), row);
  }
  return refs.map(ref => map.get(ref));
}

async function readAliasKeys(req,key,batch) {
  const [status,refs] = requestRefs(req,batch);
  if (status !== 200) return [status,refs];
  const aliases = await resolveAliases(refs,key,true);
  if (aliases.some(alias => !alias)) return denied;
  const items = aliases.map((row,index) => {
    const alias = refs[index];
    if (!row.active) return {alias,status:'invalid',queryKey:null};
    try {
      const queryKey = decrypt(row.encrypted);
      if (queryKey && digest(queryKey) === row.expected_digest) return {alias,status:'ready',queryKey};
    } catch {
      // Legacy or damaged records must never disclose a different key.
    }
    return {alias,status:'unavailable',queryKey:null};
  });
  if (batch) return [200,{items}];
  if (!aliases[0].active) return missing;
  if (!items[0].queryKey) return [409,{error:'子邮箱查询密钥不可恢复，请联系管理员'}];
  return [200,items[0]];
}

async function readBody(req,key) {
  const ref = mailboxRef(req.params.alias);
  if (!ref || !idPattern.test(req.params.id)) return invalid('邮箱或邮件编号无效');
  const [alias] = await resolveAliases([ref],key);
  if (!alias) return denied;
  if (!alias.active) return missing;
  const { rows } = await pool.query(
    `SELECT m.body_text_encrypted,m.truncated FROM mail_messages m JOIN aliases a ON a.id=m.alias_id
     WHERE a.id=$1 AND a.key_version=$2 AND ${active} AND m.id=$3 AND m.mail_expires_at>NOW()`,
    [alias.id, alias.key_version, req.params.id]);
  if (!rows.length) return missing;
  return [200, { id:req.params.id, body:decrypt(rows[0].body_text_encrypted), truncated:rows[0].truncated }];
}

function messagePage(rows, limit, preview, scannedThrough) {
  const items = rows.slice(0,limit).map(row => {
    const item = { id:row.id, sender:row.sender, subject:row.subject, received_at:row.received_at };
    if (preview) item.bodyPreview = row.body_preview;
    if (row.code_encrypted) {
      item.code = decrypt(row.code_encrypted);
      item.expiresAt = row.code_expires_at;
      item.confidence = row.confidence;
    }
    return item;
  });
  return { items, nextCursor:makePublicCursor(rows.length > limit ? rows[limit-1] : scannedThrough) };
}

function latestCode(row) {
  if (!row) return {status:'waiting',code:null};
  return {status:'received',code:decrypt(row.code_encrypted),receivedAt:row.received_at,expiresAt:row.code_expires_at};
}

async function readMail(req, key, {batch, codes}) {
  const input = batch ? req.body : req.query;
  const [status,refs] = requestRefs(req,batch);
  if (status !== 200) return [status,refs];
  const { sender = '', keyword = '', fullText = false } = input;
  if ([sender,keyword].some(s => typeof s !== 'string' || s.length > 120)) return invalid('发件人和关键词最长各 120 个字符');
  if (![true,false,'true','false'].includes(fullText)) return invalid('fullText 应为 true 或 false');
  const full = fullText === true || fullText === 'true';
  if (input.status && input.status !== 'code') return invalid('不支持的邮件状态');
  const withCode = input.status === 'code';
  if (withCode && !key.permissions.includes('code')) return [403,{error:'筛选验证码邮件需要验证码权限'}];
  if (withCode && full) return invalid('验证码筛选与全文检索不能同时使用');
  const preview = key.permissions.includes('body');
  if (full && !preview) return [403,{error:'全文检索需要正文权限'}];
  if (full && (batch || codes || !keyword.trim())) return invalid('全文检索仅支持带关键词的单邮箱邮件列表');
  const offset = integer(input.offset,0,0,1000000);
  const limit = integer(batch && input.limit === undefined ? input.limitPerMailbox : input.limit,batch ? 20 : 50,1,50);
  const days = integer(input.searchDays,30,1,30);
  const cursor = parsePublicCursor(input.cursor);
  if (offset === null || !limit || !days || !cursor || (offset && (input.cursor || full))) return invalid('分页或搜索时间参数无效');
  if (codes && (input.cursor || offset || input.limit !== undefined || input.limitPerMailbox !== undefined)) return invalid('验证码查询只返回最新有效结果');
  const aliases = await resolveAliases(refs,key);
  if (aliases.some(alias => !alias)) return denied;
  if (full) {
    if (!aliases[0].active) return [200, {items:[],nextCursor:null}];
    const retention = (await settings()).retention;
    const result = await searchBody(aliases[0], keyword.trim(),
      cursor, limit, Math.min(days,retention), sender.trim());
    return [200, messagePage(result.rows,limit,true,result.scannedThrough)];
  }

  // A rebind increments key_version. Pin each read to the exact binding we just authorized.
  const selected = new Map(aliases.filter(a => a.active).map(a => [a.id, a.key_version]));
  const columns = codes ? 'm.code_encrypted,m.code_expires_at'
    : 'm.sender,m.subject,m.received_at::text AS cursor_time' + (preview ? ',m.body_preview' : '')
      + (withCode ? ',m.code_encrypted,m.code_expires_at,m.confidence' : '');
  const { rows } = await pool.query(
    `SELECT a.id AS alias_id, hit.* FROM aliases a
     JOIN unnest($1::bigint[], $2::int[]) AS grant_row(id,version)
       ON grant_row.id=a.id AND grant_row.version=a.key_version
     CROSS JOIN LATERAL (
       SELECT m.id,m.received_at,${columns} FROM mail_messages m
       WHERE m.alias_id=a.id AND m.mail_expires_at>NOW()
         ${codes || withCode ? 'AND m.code_encrypted IS NOT NULL AND m.code_expires_at>NOW()' : ''}
         AND ($3='' OR strpos(lower(m.sender),lower($3))>0)
         AND ($4='' OR m.sender ILIKE '%' || $4 || '%' OR m.subject ILIKE '%' || $4 || '%'
              ${preview ? "OR m.body_preview ILIKE '%' || $4 || '%'" : ''})
         AND ($5::timestamptz IS NULL OR (m.received_at,m.id)<($5::timestamptz,$6::bigint))
       ORDER BY m.received_at DESC,m.id DESC LIMIT $7 OFFSET $8
     ) hit
     WHERE ${active}
     ORDER BY a.id,hit.received_at DESC,hit.id DESC`,
    [[...selected.keys()],[...selected.values()],sender.trim(),keyword.trim(),cursor.receivedAt,cursor.id,codes ? 1 : limit+1,offset]);
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.alias_id)) groups.set(row.alias_id,[]);
    groups.get(row.alias_id).push(row);
  }
  const results = aliases.map((alias,index) => {
    const messages = groups.get(alias.id) || [];
    const result = codes ? latestCode(messages[0]) : messagePage(messages,limit,preview);
    if (!batch) return result;
    const ref = refs[index];
    if (!alias.active) return { alias:ref, status:'invalid', ...(codes ? {code:null} : {items:[],nextCursor:null}) };
    if (codes) return { alias:ref, ...result };
    return { alias:ref, status:messages.length ? 'ready' : 'empty', ...result };
  });
  if (!batch && codes && !aliases[0].active) return missing;
  return [200, batch ? { items:results } : results[0]];
}

function registerQueryApi(app, authorize) {
  const base = '/api/v1/query';
  const alias = base + '/aliases/:alias';
  const query = (permission,batch=false) => authorize('query',permission,
    (req,key) => readMail(req,key,{batch,codes:permission==='code'}), batch ? 'batch_' + permission : permission);
  app.get(base + '/aliases', authorize('query','address',listAddresses));
  app.get(alias + '/key', authorize('query','aliasKey',(req,key) => readAliasKeys(req,key,false)));
  app.post(base + '/batch/keys', authorize('query','aliasKey',(req,key) => readAliasKeys(req,key,true),'batch_aliasKey'));
  app.get(alias + '/code', query('code'));
  app.get(alias + '/messages', query('list'));
  app.get(alias + '/messages/:id', authorize('query','body',readBody));
  app.post(base + '/batch/codes', query('code',true));
  app.post(base + '/batch/messages', query('list',true));
}

module.exports = { registerQueryApi };
