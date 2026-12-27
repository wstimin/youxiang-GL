'use strict';

const {pool, transaction, randomToken, digest, encrypt, decrypt, audit, extractClientIp} = require('./lib');

const linkPattern = /^cl_[A-Za-z0-9_-]{43}$/;
const invalid = {status:'invalid', code:null};
const conflict = {status:409, error:'所选邮箱或取码链接已变化，请刷新后重选'};

async function latestCode(token) {
  if (!linkPattern.test(token)) return null;
  const {rows:[row]} = await pool.query(
    `SELECT a.id, hit.code_encrypted
       FROM aliases a JOIN mail_accounts ma ON ma.id=a.mail_account_id
       LEFT JOIN LATERAL (
         SELECT m.code_encrypted FROM mail_messages m
         WHERE m.alias_id=a.id AND m.code_encrypted IS NOT NULL
           AND m.mail_expires_at>NOW() AND m.code_expires_at>NOW()
         ORDER BY m.received_at DESC, m.id DESC LIMIT 1
       ) hit ON TRUE
       WHERE a.code_link_digest=$1 AND a.enabled AND ma.enabled
         AND (a.token_expires_at IS NULL OR a.token_expires_at>NOW())`,
    [digest(token)]);
  return row;
}

// Callers hold the selected alias rows locked when issuance is possible.
async function resolveCodeLinks(db,rows,{rotate=false,external=false}) {
  const links = new Map();
  const created = [];
  for (const row of rows) {
    let token;
    if (!rotate && row.code_link_digest) {
      try { token=decrypt(row.code_link_encrypted); }
      catch { token=null; }
      if (!token || !linkPattern.test(token) || digest(token)!==row.code_link_digest) {
        if (external) continue;
        return {error:'已有取码链接不可恢复，请先撤销后重新生成',status:409};
      }
    } else {
      if (external && (!row.auto_create || row.code_link_revision!==0)) continue;
      token='cl_'+randomToken(32);
      created.push({id:row.id,hash:digest(token),encrypted:encrypt(token)});
    }
    links.set(String(row.id),{address:row.address,path:'/code/'+token});
  }
  if (created.length) {
    await db.query(
      `UPDATE aliases a SET code_link_digest=s.hash, code_link_encrypted=s.encrypted,
         code_link_revision=a.code_link_revision+$4::integer
       FROM unnest($1::bigint[],$2::text[],$3::text[]) AS s(id,hash,encrypted) WHERE a.id=s.id`,
      [created.map(r=>r.id),created.map(r=>r.hash),created.map(r=>r.encrypted),rotate?1:0]);
  }
  return {links,count:created.length};
}

async function manageLinks(db,selection,items,action,actor,ip) {
  // Serialize first use with revocation. Lock in ID order, respond in selection order.
  const {rows} = await db.query(
    `SELECT a.id,a.address,a.code_link_digest,a.code_link_encrypted,
            a.enabled AND ma.enabled AND (a.token_expires_at IS NULL OR a.token_expires_at>NOW()) AS active
       FROM aliases a JOIN mail_accounts ma ON ma.id=a.mail_account_id
       JOIN unnest($1::bigint[],$2::int[],$3::int[]) AS s(id,version,revision)
         ON a.id=s.id AND a.key_version=s.version AND a.code_link_revision=s.revision
       ORDER BY a.id FOR UPDATE OF a`,
    [selection.ids,selection.versions,items.map(item=>item.linkRevision)]);
  if (rows.length!==items.length) return conflict;
  const log = {actor,ip,target:selection.ids.join(','),action:'code_links_'+action};
  if (action==='revoke') {
    const {rowCount} = await db.query(
      `UPDATE aliases SET code_link_digest=NULL, code_link_encrypted=NULL,
       code_link_revision=code_link_revision+1 WHERE id=ANY($1::bigint[]) AND code_link_digest IS NOT NULL`,
      [selection.ids]);
    await audit({...log,detail:'已撤销 '+rowCount+' 条取码链接'},db);
    return {count:rowCount};
  }
  if (rows.some(row=>!row.active)) return {status:409,error:'所选邮箱中有停用或过期项，请先启用、续期或取消勾选'};
  const result=await resolveCodeLinks(db,rows,{rotate:action==='rotate'});
  if (result.error) return result;
  const {links,count}=result;
  await audit({...log,detail:'共 '+rows.length+' 条取码链接，签发 '+count+' 条'},db);
  if (action==='rotate') return {count};
  return {links:selection.ids.map(id=>links.get(String(id)))};
}

function registerCodeLinks(app,{adminApi,aliasSelection,noStore,rateLimit}) {
  app.get(/^\/code\/[^/]*$/,async(req,res)=>{
    noStore(res);
    res.set('X-Robots-Tag','noindex, nofollow, noarchive');
    const limited = retry => res.set('Retry-After',String(retry)).status(429).json({status:'limited',code:null});
    const ipLimit = rateLimit('code-links:'+extractClientIp(req),600,60000);
    if (!ipLimit.allowed) return limited(ipLimit.retryAfter);
    const row = await latestCode(req.path.slice('/code/'.length));
    if (!row) return res.status(404).json(invalid);
    const limit = rateLimit('code-link-alias:'+row.id,60,60000);
    if (!limit.allowed) return limited(limit.retryAfter);
    if (!row.code_encrypted) return res.json({status:'waiting',code:null});
    res.json({status:'received',code:decrypt(row.code_encrypted)});
  });

  app.post('/api/admin/aliases/code-links',...adminApi(async(req,res)=>{
    const selection=aliasSelection(req.body);
    const {items,action}=req.body || {};
    if (!selection || !['copy','export','revoke','rotate'].includes(action) ||
        items.some(item=>!Number.isInteger(item.linkRevision) || item.linkRevision<0 || item.linkRevision>2147483647)) {
      return res.status(400).json({error:'请选择 1 至 500 个不同的子邮箱及有效操作'});
    }
    const actor = 'user:'+req.admin.id;
    const ip = extractClientIp(req);
    if (!rateLimit('admin-code-links:'+actor+':'+ip,60,60000).allowed) {
      return res.status(429).json({error:'取码链接操作过于频繁，请稍后重试'});
    }
    const result=await transaction(db=>manageLinks(db,selection,items,action,actor,ip));
    if (result.error) return res.status(result.status).json({error:result.error});
    res.json(result);
  }));
}

module.exports = {registerCodeLinks,resolveCodeLinks};
