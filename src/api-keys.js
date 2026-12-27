'use strict';

const {pool, transaction, audit, extractClientIp, digest, randomToken, normalizeEmail, validEmail} = require('./lib');
const {expiryDate} = require('../public/expiry');

const grants = {
  query: ['address','code','list','body','aliasKey','codeLink','autoCodeLink'],
  manage: ['list','create','label','toggle','delete','import','accountStatus','accountCreate','accountImport','accountEdit','accountDelete']
};
const error = (message,status=400) => ({status,body:{error:message}});
const changed = () => error('授权已变更，请刷新后重新操作',409);
const notFound = () => error('密钥不存在',404);
const newToken = kind => (kind === 'query' ? 'qry_' : 'mgt_') + randomToken(32);
const different = (before,after) => before.length !== after.length || before.some(v => !after.includes(v));

// Apply the same rule union in the admin count and every external query.
// IDs are JSON strings so PostgreSQL can test membership with the ? operator.
const excluded = `(k.exclusions <> '{}'::jsonb AND COALESCE(
    (k.exclusions->'aliases') ? a.id::text
    OR (k.exclusions->'accounts') ? a.mail_account_id::text
    OR (k.exclusions->'exact') ? lower(btrim(a.label))
    OR k.exclusions->>'distribution' = CASE WHEN a.distributed_at IS NULL THEN 'undistributed' ELSE 'distributed' END
    OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(k.exclusions->'contains') AS words(term)
      WHERE strpos(lower(a.label),words.term)>0), FALSE))`;

async function normalizeExclusions(db, rules, prior) {
  if (!rules || typeof rules!=='object' || Array.isArray(rules) ||
      Object.keys(rules).some(k=>!['aliases','accounts','exact','contains','distribution'].includes(k))) return null;
  const result = {};
  if (rules.distribution !== undefined) {
    if (!['distributed','undistributed'].includes(rules.distribution)) return null;
    result.distribution = rules.distribution;
  }
  for (const name of ['exact','contains']) {
    const words = rules[name] === undefined ? [] : rules[name];
    if (!Array.isArray(words) || words.length>100 ||
        words.some(w=>typeof w!=='string' || !w.trim() || w.trim().length>80 || w.includes('\0'))) return null;
    if (words.length) result[name] = [...new Set(words.map(w=>w.trim().toLowerCase()))].sort();
  }
  for (const [name,table] of [['aliases','aliases'],['accounts','mail_accounts']]) {
    const ids = rules[name] === undefined ? [] : rules[name];
    if (!Array.isArray(ids) || ids.length>500 ||
        ids.some(id=>!['string','number'].includes(typeof id) || !/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(Number(id)))) return null;
    if (!ids.length) continue;
    const unique = [...new Set(ids.map(String))].sort();
    const existing = new Set(prior?.[name]);
    const added = unique.filter(id=>!existing.has(id));
    if (added.length && (await db.query(`SELECT id FROM ${table} WHERE id=ANY($1::bigint[]) FOR SHARE`,[added])).rowCount!==added.length) return null;
    result[name] = unique;
  }
  return result;
}

async function readKeys(kind) {
  const {rows} = await pool.query(`WITH usage AS (
      SELECT target, count(*)::int AS calls FROM audit_logs
      WHERE actor='api:'||$1 AND created_at>=CURRENT_DATE GROUP BY target
    )
    SELECT k.id,k.name,k.hint,k.scope_type,k.permissions,k.allowed_emails,k.paused,k.revision,
      k.exclusions,k.code_link_origin,
      CASE WHEN k.exclusions='{}'::jsonb THEN 0 ELSE (
        SELECT count(*)::int FROM aliases a WHERE ${excluded} AND (
          k.scope_type='all' OR (k.scope_type='accounts' AND a.mail_account_id=ANY(k.scope))
          OR (k.scope_type='aliases' AND a.id=ANY(k.scope) AND
            (a.bound_since IS NULL OR a.bound_since<=COALESCE(k.scope_since,k.created_at))))
      ) END AS excluded_count,
      k.expires_at,k.last_used_at,COALESCE(u.calls,0) AS calls,
      CASE WHEN k.scope_type='aliases' THEN ARRAY(
        SELECT a.id FROM aliases a WHERE a.id=ANY(k.scope)
        AND (a.bound_since IS NULL OR a.bound_since<=COALESCE(k.scope_since,k.created_at))
      ) ELSE ARRAY(SELECT id FROM mail_accounts WHERE id=ANY(k.scope)) END AS scope
    FROM api_keys k LEFT JOIN usage u ON u.target=k.id::text WHERE k.kind=$1 ORDER BY k.id DESC`,[kind]);
  return rows;
}

function termFor(body, current) {
  if (body.expiry !== undefined) {
    const base = body.expiry?.extend && current?.expires_at > new Date() ? current.expires_at : new Date();
    return expiryDate(body.expiry,base);
  }
  if (body.days === undefined && current) return current.expires_at;
  return expiryDate({unit:'days',value:Number(body.days)});
}

async function configuration(db,kind,body,current) {
  const type = body.scopeType ?? current?.scope_type ?? (kind==='query' ? 'aliases' : 'accounts');
  const name = typeof body.name==='string' ? body.name.trim() : '';
  const permissions = Array.isArray(body.permissions) ? [...new Set(body.permissions)] : [];
  if (!name || name.length>80) return error('请填写 1 至 80 字的密钥名称');
  if (!permissions.length || !permissions.every(p=>grants[kind].includes(p))) return error('请选择有效权限');
  const links = permissions.includes('codeLink');
  if (permissions.includes('autoCodeLink') && !links) return error('自动生成需要同时授权获取取码链接');
  let origin = null;
  if (links) {
    if (!permissions.some(p=>p!=='codeLink' && p!=='autoCodeLink')) return error('请选择至少一项查询接口权限');
    const value = body.codeLinkOrigin ?? current?.code_link_origin;
    let url;
    try { url = new URL(value); } catch { return error('请填写取码链接的 HTTPS 站点地址'); }
    if (url.protocol!=='https:' || url.username || url.password || url.pathname!=='/' || url.search || url.hash ||
        typeof value!=='string' || value.length>512 || value.includes('\\')) return error('取码站点只允许 HTTPS 域名和端口');
    origin = url.origin;
  }
  if (body.scopeType===null || (kind==='query' ? !['aliases','accounts','all'].includes(type) : type!=='accounts')
      || (body.scope !== undefined && !Array.isArray(body.scope))) return error('授权范围无效');
  const scope = [...new Set((body.scope || []).map(id=> typeof id==='string' && /^\d+$/.test(id) ? Number(id) : id))];
  const provision = permissions.some(p=>p==='accountCreate'||p==='accountImport');
  const allowed = provision ? [...new Set(String(body.allowedEmails || '').split(/[\s,，]+/).filter(Boolean).map(normalizeEmail))] : [];
  if (provision && (!allowed.length || allowed.length>50 || !allowed.every(validEmail))) return error('新增母邮箱必须预先授权具体邮箱地址，最多 50 个');
  if ((type==='all' ? scope.length : !scope.length && !provision) || scope.length>500
      || !scope.every(id=>Number.isSafeInteger(id)&&id>0)) return error('请按授权范围选择邮箱，最多 500 个');
  const expires = termFor(body,current);
  if (expires === undefined) return error('请填写有效期限');
  const oldIds = current?.scope.map(Number) || [];
  let scopeChanged = type!==current?.scope_type || different(oldIds,scope);
  if (scope.length && type==='aliases') {
    const {rows} = await db.query(`SELECT id,bound_since::text AS binding,
      COALESCE(bound_since>$2::timestamptz,FALSE) AS moved FROM aliases WHERE id=ANY($1::bigint[]) FOR SHARE`,
      [scope,current?.since || null]);
    if (rows.length!==scope.length) return error('授权对象不存在，请刷新后重选');
    // Only an explicit selection from a fresh directory may authorize a new binding.
    if (body.bindings!==undefined && rows.some(row=>body.bindings?.[row.id]!==row.binding)) return changed();
    if (current?.scope_type==='aliases' && rows.some(row=>row.moved && oldIds.includes(Number(row.id)))) {
      if (!body.bindings) return changed();
      scopeChanged = true;
    }
  } else if (scope.length && scopeChanged) {
    const selected = await db.query('SELECT id FROM mail_accounts WHERE id=ANY($1::bigint[]) FOR SHARE',[scope]);
    if (selected.rowCount!==scope.length) return error('授权对象不存在，请刷新后重选');
  }
  if (kind!=='query' && body.exclusions!==undefined) return error('只有查询 API 支持排除规则');
  const prior = current?.exclusions || {};
  const exclusions = body.exclusions===undefined ? prior : await normalizeExclusions(db,body.exclusions,prior);
  if (!exclusions) return error('排除规则无效，请检查备注、分发状态和邮箱选择');
  return {type,name,scope,allowed,permissions,expires,scopeChanged,exclusions,origin};
}

function describe(before,after) {
  const parts = [];
  if (before.code_link_origin!==after.origin) parts.push('取码站点已变更');
  if (before.name!==after.name) parts.push('名称已更新');
  if (after.scopeChanged) {
    const prior = before.scope_type===after.type ? before.scope.map(Number) : [];
    const added = after.scope.filter(id=>!prior.includes(id)).length;
    const removed = before.scope.length - (after.scope.length-added);
    parts.push(`范围 ${before.scope_type} → ${after.type}，新增 ${added}，移除 ${removed}`);
  }
  const fields = new Set([...Object.keys(before.exclusions),...Object.keys(after.exclusions)]);
  if ([...fields].some(k=>JSON.stringify(before.exclusions[k])!==JSON.stringify(after.exclusions[k]))) parts.push('排除规则已更新');
  if (different(before.permissions,after.permissions)) parts.push('权限 '+before.permissions.join('/')+' → '+after.permissions.join('/'));
  if (different(before.allowed_emails,after.allowed)) parts.push('预授权地址已修改');
  if (String(before.expires_at)!==String(after.expires)) parts.push('有效期至 '+(after.expires?.toISOString() || '永久'));
  return parts.join('，') || '配置未变';
}

function registerKeyRoutes(app, adminApi, admin) {
  const record = (req,action,id,detail='',db=pool) => audit({actor:'user:'+req.admin.id,
    action:req.params.kind+'_'+action,target:String(id),detail,ip:extractClientIp(req)},db);

  app.get(admin+'/choices',...adminApi(async(req,res)=>{
    if (req.params.kind!=='query') return res.sendStatus(404);
    const after = Number(req.query.after || 0);
    if (!Number.isSafeInteger(after) || after<0) return res.status(400).json({error:'分页参数无效'});
    const {rows} = await pool.query(`SELECT id,address AS name,label,mail_account_id AS parent,(distributed_at IS NOT NULL) AS distributed,bound_since::text AS binding
      FROM aliases WHERE id>$1 ORDER BY id LIMIT 501`,[after]);
    res.json({items:rows.slice(0,500),next:rows.length>500 ? rows[499].id : null});
  }));

  app.post(admin,...adminApi(async(req,res)=>{
    const {kind} = req.params;
    const result = await transaction(async db=>{
      const config = await configuration(db,kind,req.body);
      if (config.status) return config;
      const {name,scope,permissions,expires,allowed,type} = config;
      const token = newToken(kind);
      const key = await db.query(`INSERT INTO api_keys(kind,name,token_digest,hint,scope,permissions,expires_at,allowed_emails,scope_type,exclusions,code_link_origin)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,[kind,name,digest(token),token.slice(-5),scope,permissions,expires,allowed,type,JSON.stringify(config.exclusions),config.origin]);
      await record(req,'created',key.rows[0].id,`${type} · ${scope.length}${Object.keys(config.exclusions).length?' · 已设排除规则':''} · ${permissions.join('/')} · ${expires?.toISOString() || '永久'}`,db);
      return {status:201,body:{token}};
    });
    res.status(result.status).json(result.body);
  }));

  async function changeKey(req, res) {
    const {kind,id} = req.params;
    if (!grants[kind] || !/^[1-9]\d{0,17}$/.test(id)) return res.status(404).json(notFound().body);
    const body = req.body || {};
    const action = req.method==='DELETE' ? 'revoked' : body.action ?? 'edit';
    const result = await transaction(async db=>{
      const {rows:[key]} = await db.query(`SELECT id,name,scope,scope_type,permissions,allowed_emails,exclusions,code_link_origin,
        expires_at,paused,revision,COALESCE(scope_since,created_at)::text AS since
        FROM api_keys WHERE kind=$1 AND id=$2 FOR UPDATE`,[kind,id]);
      if (!key) return notFound();
      if (body.revision!==undefined && body.revision!==key.revision) return changed();
      const response = {ok:true};
      let detail = '';
      if (req.method==='DELETE') {
        await db.query('DELETE FROM api_keys WHERE id=$1',[id]);
      } else if (action==='edit') {
        const config = await configuration(db,kind,body,key);
        if (config.status) return config;
        const {name,type,scope,permissions,allowed,expires,scopeChanged} = config;
        await db.query(`UPDATE api_keys SET name=$2,scope_type=$3,scope=$4,permissions=$5,allowed_emails=$6,
          expires_at=$7,exclusions=$9,code_link_origin=$10,scope_since=CASE WHEN $8 THEN NOW() ELSE scope_since END,revision=revision+1 WHERE id=$1`,
          [id,name,type,scope,permissions,allowed,expires,scopeChanged,JSON.stringify(config.exclusions),config.origin]);
        detail = describe(key,config);
      } else if (action==='renew') {
        const expires = termFor(body,key);
        if (expires===undefined || (body.expiry===undefined && body.days===undefined)) return error('请选择有效期');
        await db.query('UPDATE api_keys SET expires_at=$2,revision=revision+1 WHERE id=$1',[id,expires]);
        detail = (key.expires_at?.toISOString() || '永久')+' → '+(expires?.toISOString() || '永久');
      } else if (action==='pause'||action==='resume') {
        await db.query('UPDATE api_keys SET paused=$2,revision=revision+1 WHERE id=$1',[id,action==='pause']);
      } else if (action==='reset') {
        response.token = newToken(kind);
        await db.query('UPDATE api_keys SET token_digest=$2,hint=$3,revision=revision+1 WHERE id=$1',
          [id,digest(response.token),response.token.slice(-5)]);
      } else return error('操作不支持');
      await record(req,action,id,detail,db);
      return {status:200,body:response};
    });
    res.status(result.status).json(result.body);
  }
  app.patch(admin+'/:id',...adminApi(changeKey));
  app.delete(admin+'/:id',...adminApi(changeKey));
}

module.exports = {registerKeyRoutes,readKeys,grants,excluded};
