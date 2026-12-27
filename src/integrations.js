'use strict';

const { pool, transaction, digest, audit, encrypt, validEmail, normalizeEmail, extractClientIp } = require('./lib');
const { createAlias, mailProviders } = require('./mailboxes');
const { configuredEndpoint, pullPage } = require('./sources');
const { registerQueryApi } = require('./query-api');

const { registerCustomSources } = require('./source-admin');
const { registerKeyRoutes, readKeys, grants } = require('./api-keys');

function registerIntegrations(app, adminApi) {
  const admin = '/api/admin/integrations/:kind';
  app.use(admin, (req, res, next) => {
    if (!['query', 'manage', 'provider'].includes(req.params.kind)) return res.sendStatus(404);
    next();
  });
  const record = (req, action, target) => audit({ actor: 'user:' + req.admin.id, action: req.params.kind + '_' + action, target: String(target), ip: extractClientIp(req) });

  app.get(admin, ...adminApi(async (req, res) => {
    const { kind } = req.params;
    const source = kind === 'provider';
    const module = await pool.query('SELECT enabled FROM api_modules WHERE kind=$1', [kind]);
    const keys = source
      ? await pool.query('SELECT id,name,account_id,minutes,last_uid,last_used_at,last_error,next_sync,custom_config IS NOT NULL AS custom,oauth_access IS NOT NULL AS graph FROM api_sources ORDER BY id DESC')
      : {rows:await readKeys(kind)};
    const actor = 'api:' + kind;
    const logs = await pool.query('SELECT action,target,detail,created_at FROM audit_logs WHERE actor=$1 ORDER BY id DESC LIMIT 50', [actor]);
    const metrics = await pool.query(`SELECT count(*)::int AS calls, count(*) FILTER (WHERE detail <> 'ok')::int AS failed
      FROM audit_logs WHERE actor=$1 AND created_at >= CURRENT_DATE`, [actor]);
    const accounts = await pool.query('SELECT m.id,m.email AS name,m.account_label AS label,m.pending_auth,m.enabled, (SELECT count(*)::int FROM aliases a WHERE a.mail_account_id=m.id) AS alias_count FROM mail_accounts m ORDER BY m.email');
    res.json({ enabled: module.rows[0].enabled, keys: keys.rows, choices: source ? accounts.rows : undefined, accounts: source ? undefined : accounts.rows, logs: logs.rows,
      metrics: metrics.rows[0], permissions: grants[kind], configured: source && Boolean(configuredEndpoint()) });
  }));

  app.patch(admin, ...adminApi(async (req, res) => {
    if (typeof req.body.enabled !== 'boolean') return res.status(400).json({ error: '请选择启用状态' });
    await pool.query('UPDATE api_modules SET enabled=$1 WHERE kind=$2', [req.body.enabled, req.params.kind]);
    await record(req, 'switch', req.body.enabled);
    res.json({ ok: true });
  }));

  app.post(admin, (req,res,next)=>req.params.kind==='provider' ? next() : next('route'), ...adminApi(async (req,res) => {
    const name = String(req.body.name || '').trim().slice(0,80);
    const scope = Array.isArray(req.body.scope) ? req.body.scope.map(Number) : [];
    if (!name || scope.length!==1 || !Number.isSafeInteger(scope[0]) || !(await pool.query('SELECT id FROM mail_accounts WHERE id=$1',scope)).rowCount) {
      return res.status(400).json({error:'请填写名称并选择母邮箱'});
    }
    const endpoint = configuredEndpoint();
    const secret = String(req.body.secret || '').trim();
    const minutes = Number(req.body.minutes);
    if (!endpoint || !secret || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      return res.status(400).json({ error: '请检查固定接入地址、母邮箱、凭据及同步间隔' });
    }
    try { await pullPage(endpoint, secret, 0, 1); }
    catch { return res.status(400).json({ error: '连接测试失败，请检查授权与上游返回格式' }); }
    const source = await pool.query(`INSERT INTO api_sources(name,account_id,endpoint,secret_encrypted,minutes)
      VALUES($1,$2,$3,$4,$5) RETURNING id`, [name, scope[0], endpoint, encrypt(secret), minutes]);
    await record(req, 'connected', source.rows[0].id);
    return res.status(201).json({ ok: true });
  }));

  app.delete(admin+'/:id', (req,res,next)=>req.params.kind==='provider' ? next() : next('route'), ...adminApi(async (req,res)=>{
    const removed=await pool.query('DELETE FROM api_sources WHERE id=$1 RETURNING account_id',[req.params.id]);
    if(!removed.rowCount) return res.status(404).json({error:'来源不存在'});
    await pool.query(`UPDATE mail_accounts SET status='pending',sync_status='pending',last_error=NULL WHERE id=$1 AND provider='api'
      AND NOT EXISTS(SELECT 1 FROM api_sources WHERE account_id=$1)`,[removed.rows[0].account_id]);
    await record(req,'revoked',req.params.id);
    res.json({ok:true});
  }));

  registerCustomSources(app,adminApi);
  registerKeyRoutes(app,adminApi,admin);

  function authorize(kind, permission, handler, action = permission) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const token = /^Bearer ([\w-]{30,100})$/.exec(req.get('authorization') || '')?.[1];
      if (!token) return res.status(401).json({ error: '需要 Bearer 密钥' });
      const result = await pool.query(`UPDATE api_keys SET last_used_at=NOW(),
        requests=CASE WHEN minute=date_trunc('minute', NOW()) THEN requests+1 ELSE 1 END,
        minute=date_trunc('minute',NOW()) WHERE token_digest=$1 AND kind=$2 AND NOT paused AND (expires_at IS NULL OR expires_at>NOW())
        AND EXISTS(SELECT 1 FROM api_modules WHERE kind=$2 AND enabled)
        RETURNING id,scope,scope_type,permissions,requests,COALESCE(scope_since,created_at)::text AS created_at,allowed_emails,revision,exclusions <> '{}'::jsonb AS has_exclusions`, [digest(token), kind]);
      const key = result.rows[0];
      if (!key) return res.status(401).json({ error: '密钥无效、已暂停或模块已关闭' });
      const log = { actor: 'api:' + kind, action, target: String(key.id), ip: extractClientIp(req) };
      let reply;
      try {
        reply = key.requests > 60 ? [429, { error: '请求过于频繁' }]
          : !key.permissions.includes(permission) ? [403, { error: '操作未授权' }]
          : await handler(req, key);
      } finally {
        const status = reply?.[0] ?? 500;
        if (kind === 'query' && permission !== 'aliasKey' && status === 200 &&
            (reply[1].queryKey || reply[1].items?.some(item => item.queryKey))) {
          log.action += '+aliasKey';
        }
        if (kind==='query' && status===200 && (reply[1].codeLink || reply[1].items?.some(item=>item.codeLink))) {
          log.action += key.issuedLinks ? '+autoCodeLink' : '+codeLink';
        }
        if (key.requests <= 61) await audit({ ...log, detail: status < 400 ? 'ok' : String(status) });
      }
      res.status(reply[0]).json(reply[1]);
    };
  }

  const denied = [403, { error: '邮箱不在授权范围内' }];
  const missing = [404, { error: '记录不存在' }];
  const offset = req => Math.min(1000000, Math.max(0, parseInt(req.query.offset, 10) || 0));
  registerQueryApi(app, authorize);

  const manage = '/api/v1/manage/accounts';
  app.get(manage, authorize('manage', 'list', async (req, key) => {
    const result = await pool.query('SELECT id,email,account_label,provider,enabled,status,last_synced_at FROM mail_accounts WHERE id=ANY($1::bigint[]) ORDER BY id LIMIT 50 OFFSET $2', [key.scope, offset(req)]);
    return [200, { items: result.rows }];
  }));
  const scoped = (permission, handler) => authorize('manage', permission, (req, key) =>
    key.scope.map(String).includes(req.params.account) ? handler(req, req.params.account) : denied);
  const accounts = manage + '/:account';
  // External clients provision disabled records only. Authorization stays on the admin page.
  async function provision(key, items) {
    if (!Array.isArray(items) || !items.length || items.length > 50 ||
        items.some(item => !Object.hasOwn(mailProviders,item?.provider) || !validEmail(item?.email) ||
          Object.keys(item).some(field => !['email','provider','label'].includes(field)))) {
      return [400, {error:'请仅提交邮箱地址、服务商和可选备注'}];
    }
    if (items.some(item => !key.allowed_emails.includes(normalizeEmail(item.email)))) return denied;
    const created = await transaction(async db => {
      const locked = await db.query("SELECT id FROM api_keys WHERE id=$1 AND revision=$2 AND NOT paused AND (expires_at IS NULL OR expires_at>NOW()) AND EXISTS(SELECT 1 FROM api_modules WHERE kind='manage' AND enabled) FOR UPDATE", [key.id,key.revision]);
      if (!locked.rowCount) return [];
      const ids = [];
      for (const item of items) {
        const config = mailProviders[item.provider];
        const inserted = await db.query(
          `INSERT INTO mail_accounts(email,provider,account_label,host,port,secure,app_password_encrypted,enabled,pending_auth,status)
           VALUES ($1,$2,$3,$4,$5,TRUE,'',FALSE,TRUE,'pending_auth') ON CONFLICT(email) DO NOTHING RETURNING id`,
          [normalizeEmail(item.email),item.provider,String(item.label || '').slice(0,80),config.host,config.port]);
        if (inserted.rowCount) ids.push(inserted.rows[0].id);
      }
      if (ids.length) await db.query('UPDATE api_keys SET scope=scope || $2::bigint[],revision=revision+1 WHERE id=$1',[key.id,ids]);
      return ids;
    });
    return [200, { created, skipped:items.length-created.length }];
  }
  app.post(manage, authorize('manage','accountCreate',(req,key) => provision(key,[req.body])));
  app.post(manage + '/import', authorize('manage','accountImport',(req,key) => provision(key,req.body?.items)));
  app.patch(accounts, scoped('accountEdit', async (req,account) => {
    if (typeof req.body?.label !== 'string' || Object.keys(req.body).length !== 1) return [400,{error:'仅允许修改备注'}];
    return changed(await pool.query('UPDATE mail_accounts SET account_label=$1,updated_at=NOW() WHERE id=$2',[req.body.label.slice(0,80),account]));
  }));
  app.delete(accounts, scoped('accountDelete', async (req,account) => {
    const result = await pool.query(`DELETE FROM mail_accounts WHERE id=$1 AND email=$2 AND NOT enabled
      AND sync_locked_at IS NULL AND NOT EXISTS (SELECT 1 FROM aliases WHERE mail_account_id=$1)
      AND NOT EXISTS (SELECT 1 FROM mail_messages WHERE mail_account_id=$1)
      AND NOT EXISTS (SELECT 1 FROM api_sources WHERE account_id=$1)
      AND NOT EXISTS (SELECT 1 FROM mail_import_items WHERE mail_account_id=$1 AND completed_at IS NULL)`,
      [account,normalizeEmail(req.body?.confirmEmail)]);
    return result.rowCount ? [200,{ok:true}] : [409,{error:'仅允许确认地址后删除已停用且无关联数据的母邮箱'}];
  }));
  const aliases = accounts + '/aliases';
  app.get(aliases, scoped('list', async (req, account) => {
    const result = await pool.query('SELECT id,address,label,enabled FROM aliases WHERE mail_account_id=$1 ORDER BY id LIMIT 50 OFFSET $2', [account, offset(req)]);
    return [200, { items: result.rows }];
  }));
  const create = async (items, account) => {
    if (!Array.isArray(items) || !items.length || items.length > 50 || items.some(i => !validEmail(normalizeEmail(i?.address)))) {
      return [400, { error: '请提交 1 至 50 个有效子邮箱地址' }];
    }
    const created = await transaction(async db => {
      const ids = [];
      for (const item of items) {
        const entry = await createAlias(db, account, normalizeEmail(item.address), String(item.label || '').trim().slice(0, 80), { startNow: true });
        if (entry) ids.push(entry.alias.id);
      }
      return ids;
    });
    return [200, { created, skipped: items.length - created.length }];
  };
  app.post(aliases, scoped('create', (req, account) => create([req.body], account)));
  app.post(aliases + '/import', scoped('import', (req, account) => create(req.body?.items, account)));
  const changed = result => result.rowCount ? [200, { ok: true }] : missing;
  app.patch(aliases + '/:id', scoped('label', async (req, account) => typeof req.body?.label === 'string'
    ? changed(await pool.query('UPDATE aliases SET label=$1,updated_at=NOW() WHERE mail_account_id=$2 AND id=$3', [req.body.label.slice(0, 80), account, req.params.id]))
    : [400, { error: '请提供 label' }]));
  app.delete(aliases + '/:id', scoped('delete', async (req, account) =>
    changed(await pool.query('DELETE FROM aliases WHERE mail_account_id=$1 AND id=$2', [account, req.params.id]))));
  for (const parent of [true, false]) {
    const path = parent ? accounts : aliases + '/:id';
    app.patch(path + '/status', scoped(parent ? 'accountStatus' : 'toggle', async (req, account) => {
      if (typeof req.body?.enabled !== 'boolean') return [400, { error: '请提供 enabled 布尔值' }];
      return changed(parent
        ? await pool.query('UPDATE mail_accounts SET enabled=$1,updated_at=NOW() WHERE id=$2 AND NOT pending_auth', [req.body.enabled, account])
        : await pool.query('UPDATE aliases SET enabled=$1,updated_at=NOW() WHERE mail_account_id=$2 AND id=$3', [req.body.enabled, account, req.params.id]));
    }));
  }
}

module.exports = { registerIntegrations };
