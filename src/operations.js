'use strict';

const { pool, transaction, audit, extractClientIp, normalizeEmail, decrypt, defaultMailRefreshSeconds, defaultMailRetentionDays, applyMailRetention } = require('./lib');
const { recipientAddresses } = require('./extract');
const { expiryDate } = require('../public/expiry');
const { version } = require('../package.json');

const build = { version, revision: process.env.APP_REVISION || '' };
const settingsSql = `SELECT COALESCE(poll_seconds, $1) AS poll, COALESCE(refresh_seconds, $2) AS refresh,
  COALESCE(retention_days,$3) AS retention, purchase_url AS "purchaseUrl", checked_at, release_version, release_note, check_error FROM system_settings`;
async function settings() {
  const result = await pool.query(settingsSql, [
    Math.max(5, Number(process.env.IMAP_POLL_SECONDS || 15)),
    defaultMailRefreshSeconds(),
    defaultMailRetentionDays()
  ]);
  return result.rows[0];
}

function validPurchaseUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\/[^/\\\s]/i.test(value) || /[\s\\\u0000-\u001f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

function isNewer(latest, current) {
  const parts = current.split('.').map(Number);
  for (const [i, part] of latest.split('.').map(Number).entries()) {
    if (part !== parts[i]) return part > parts[i];
  }
  return false;
}

async function checkRelease() {
  const claimed = await pool.query(`UPDATE system_settings SET checked_at=NOW(),check_error='正在检查'
    WHERE checked_at IS NULL OR checked_at < NOW()-interval '1 minute' RETURNING checked_at`);
  if (!claimed.rowCount) return;
  let latest = null;
  let note = '';
  let error = '';
  try {
    const response = await fetch('https://api.github.com/repos/wstimin/youxiang-GL/releases/latest',
      { headers: { 'User-Agent': 'CodeMail/' + version }, redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(String(response.status));
    const release = await response.json();
    if (release.draft || release.prerelease || !/^v?\d+\.\d+\.\d+$/.test(release.tag_name)) throw new Error();
    latest = release.tag_name.replace(/^v/, '');
    note = String(release.body || '').slice(0, 4000);
  } catch {
    error = '检查失败，请确认网络和项目是否已发布稳定版';
  }
  await pool.query('UPDATE system_settings SET release_version=$1, release_note=$2, check_error=$3', [latest, note, error]);
  await audit({ actor:'system', action:'release_check', detail: error || latest });
}

async function maintenanceState() {
  const { rows } = await pool.query(`SELECT detail FROM runtime_status WHERE service='maintenance'
    AND heartbeat_at>NOW()-interval '60 seconds'`);
  const jobs = await pool.query('SELECT id,operation,target,status,step,details,updated_at FROM maintenance_jobs ORDER BY id DESC LIMIT 10');
  let executor = null;
  if (rows.length) {
    try { executor = JSON.parse(rows[0].detail); } catch { /* incompatible executor */ }
  }
  return { executor, jobs:jobs.rows };
}

function registerOperations(app, adminApi) {
  app.get('/api/version', (_req, res) => res.set('Cache-Control','no-store').json(build));
  app.get('/api/admin/system', ...adminApi(async (_req, res) => {
    const config = await settings();
    res.json({ ...build, ...config, installMode:process.env.INSTALL_MODE || 'linux', ...await maintenanceState(), available: Boolean(config.release_version && isNewer(config.release_version,version)) });
  }));
  app.post('/api/admin/maintenance', ...adminApi(async (req, res) => {
    const { operation, target = '' } = req.body;
    if (!['upgrade','backup','verify','rollback'].includes(operation) || typeof target !== 'string') {
      return res.status(400).json({ error:'无效操作' });
    }
    const { executor } = await maintenanceState();
    if (!executor) return res.status(503).json({ error:'主机维护执行服务未连接' });
    const config = await settings();
    const permitted = operation === 'upgrade'
      ? !config.check_error && target && target===config.release_version && target===executor.version &&
        executor.from===version && isNewer(target,version)
      : operation === 'rollback' ? target && target===executor.rollback : target==='';
    if (!permitted) return res.status(409).json({error:'目标版本未获批准，请重新检查更新'});
    const result = await pool.query(`INSERT INTO maintenance_jobs(admin_id,operation,target)
      VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`,[req.admin.id,operation,target]);
    if (!result.rowCount) return res.status(409).json({error:'已有维护任务，请查看执行记录'});
    await audit({actor:'user:'+req.admin.id,action:operation+'_queued',target:String(result.rows[0].id),ip:extractClientIp(req)});
    res.status(202).json(result.rows[0]);
  }));
  app.post('/api/admin/system/check', ...adminApi(async (_req, res) => {
    await checkRelease();
    res.json({ ok:true });
  }));
  app.patch('/api/admin/system', ...adminApi(async (req, res) => {
    const { poll, refresh, retention = null, purchaseUrl } = req.body;
    const link = typeof purchaseUrl === 'string' ? purchaseUrl.trim() : purchaseUrl;
    if (link !== undefined && link !== '' && !validPurchaseUrl(link)) {
      return res.status(400).json({error:'请填写完整的 HTTP 或 HTTPS 购买地址，或留空隐藏按钮'});
    }
    if (retention !== null && (!Number.isInteger(retention) || retention<1 || retention>30)) {
      return res.status(400).json({error:'邮件保留天数应为 1 至 30 天'});
    }
    if (!Number.isInteger(poll) || poll < 5 || poll > 300 || !Number.isInteger(refresh) || refresh < 15 || refresh > 300) {
      return res.status(400).json({ error:'收信间隔应为 5 至 300 秒，前台刷新间隔应为 15 至 300 秒' });
    }
    await transaction(async db => {
      await db.query(`UPDATE system_settings SET poll_seconds=$1, refresh_seconds=$2,
        retention_days=COALESCE($3,retention_days), purchase_url=COALESCE($4,purchase_url)`, [poll,refresh,retention,link ?? null]);
      await applyMailRetention(db);
      await audit({ actor:'user:' + req.admin.id, action:'system_settings', detail: 'poll=' + poll + ', refresh=' + refresh + ', retention=' + (retention ?? 'unchanged') + (link === undefined ? '' : ', purchase=' + (link ? 'on' : 'off')), ip:extractClientIp(req) }, db);
    });
    res.json({ ok:true });
  }));
  app.post('/api/admin/bulk/:resource', ...adminApi(async (req, res) => {
    const {ids,enabled,expiry} = req.body;
    const table = {accounts:'mail_accounts',aliases:'aliases'}[req.params.resource];
    const timing = table==='aliases' && expiry!==undefined;
    const value = timing ? expiryDate(expiry) : enabled;
    if (typeof table!=='string' || (timing ? enabled!==undefined || value===undefined : typeof enabled!=='boolean' || expiry!==undefined)
        || !Array.isArray(ids) || !ids.length || ids.length>500 || !ids.every(id=>Number.isSafeInteger(id)&&id>0)) {
      return res.status(400).json({error:'请选择 1 至 500 条有效记录并检查操作'});
    }
    const column = timing ? 'token_expires_at' : 'enabled';
    const updated = await pool.query('UPDATE '+table+' SET '+column+'=$1,updated_at=NOW() WHERE id=ANY($2::bigint[])'
      +(table==='mail_accounts' ? ' AND NOT pending_auth' : '')+' RETURNING id',[value,ids]);
    const done = new Set(updated.rows.map(row=>Number(row.id)));
    const action = table+(timing ? '_expiry' : enabled ? '_enabled' : '_disabled');
    const detail = timing ? (value?.toISOString() || '永久')+' · '+done.size+' 个' : [...done].join(',');
    await audit({actor:'user:'+req.admin.id,action,detail,ip:extractClientIp(req)});
    res.json({count:done.size,missing:ids.filter(id=>!done.has(id))});
  }));
  app.get('/api/admin/mail-review', ...adminApi(async (req, res) => {
    const before = Number(req.query.before) || null;
    const account = Number(req.query.account) || null;
    const { rows } = await pool.query(`SELECT m.id, m.mail_account_id, m.alias_id, m.received_at,
      m.recipients_encrypted, a.address, a.mail_account_id AS owner, a.bound_since
      FROM mail_messages m JOIN aliases a ON m.alias_id=a.id
      WHERE m.mail_expires_at>NOW() AND NOT m.assignment_locked AND ($1::bigint IS NULL OR m.id<$1)
      AND ($2::bigint IS NULL OR m.mail_account_id=$2) ORDER BY m.id DESC LIMIT 101`, [before, account]);
    const page = rows.slice(0,100);
    const flags = [];
    for (const row of page) {
      let reason;
      if (row.owner !== row.mail_account_id) reason = '母邮箱不一致';
      else if (row.bound_since && row.received_at < row.bound_since) reason = '早于当前绑定';
      else {
        try {
          const saved = decrypt(row.recipients_encrypted);
          if (!saved) reason = '缺少原收件信息';
          else if (!recipientAddresses('To: ' + saved).has(row.address)) reason = '留存地址未命中';
        } catch { reason = '收件信息不可读取'; }
      }
      if (reason) flags.push({ id:row.id, aliasId:row.alias_id, receivedAt:row.received_at, reason });
    }
    res.json({ flags, scanned:page.length, next:rows.length>100 ? page.at(-1).id : null });
  }));

  app.post('/api/admin/messages/:id/quarantine', ...adminApi(async (req,res) => {
    const result = await transaction(async db => {
      const message = await db.query(`UPDATE mail_messages SET alias_id=NULL
        WHERE id=$1 AND alias_id=$2 AND NOT assignment_locked AND mail_expires_at>NOW()
        RETURNING mail_account_id,message_id,sender,subject,mailbox_paths,received_at`, [req.params.id,req.body.aliasId]);
      if (!message.rowCount) return false;
      const m = message.rows[0];
      await db.query(`INSERT INTO unmatched_messages(mail_account_id,message_key,sender,subject,mailbox_paths,received_at)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (mail_account_id,message_key) DO NOTHING`,
        [m.mail_account_id,m.message_id,m.sender,m.subject,m.mailbox_paths,m.received_at]);
      await db.query('DELETE FROM verification_messages WHERE alias_id=$1 AND message_key=$2', [req.body.aliasId,m.message_id]);
      await db.query(`INSERT INTO audit_logs(actor,action,target,detail) VALUES ($1,'mail_quarantine',$2,$3)`,
        ['user:' + req.admin.id,req.params.id,'alias ' + req.body.aliasId + ' → unmatched']);
      return true;
    });
    if (!result) return res.status(409).json({ error:'邮件已变更，请重新核查' });
    res.json({ ok:true });
  }));

  app.get('/api/admin/unmatched/:id', ...adminApi(async (req,res) => {
    const result = await pool.query(`SELECT m.recipients_encrypted FROM unmatched_messages u JOIN mail_messages m
      ON m.mail_account_id=u.mail_account_id AND m.message_id=u.message_key
      WHERE u.id=$1 AND m.mail_expires_at>NOW() AND m.alias_id IS NULL`, [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error:'邮件已失效或仅剩历史摘要' });
    res.json({ recipients:decrypt(result.rows[0].recipients_encrypted) || '' });
  }));

  app.post('/api/admin/unmatched/:id/assign', ...adminApi(async (req, res) => {
    const address = normalizeEmail(req.body.address);
    const assigned = await transaction(async db => {
      const matched = await db.query(`SELECT m.id AS message_id,a.id AS alias_id FROM unmatched_messages u
        JOIN mail_messages m ON m.mail_account_id=u.mail_account_id AND m.message_id=u.message_key
        JOIN aliases a ON a.mail_account_id=m.mail_account_id
        WHERE u.id=$1 AND a.address=$2 AND a.enabled AND m.alias_id IS NULL AND NOT m.assignment_locked
          AND (a.bound_since IS NULL OR m.received_at >= a.bound_since) AND m.mail_expires_at>NOW()
        FOR UPDATE OF a,m,u`, [req.params.id, address]);
      if (!matched.rowCount) return false;
      const { message_id, alias_id } = matched.rows[0];
      await db.query('UPDATE mail_messages SET alias_id=$1,assignment_locked=TRUE WHERE id=$2', [alias_id,message_id]);
      await db.query('DELETE FROM unmatched_messages WHERE id=$1', [req.params.id]);
      await db.query(`INSERT INTO audit_logs(actor,action,target,detail) VALUES ($1,'mail_assigned',$2,$3)`,
        ['user:' + req.admin.id, String(message_id), 'unmatched → alias ' + alias_id]);
      return true;
    });
    if (!assigned) return res.status(409).json({ error:'请核实原母邮箱、启用状态、绑定时间和邮件保留期' });
    res.json({ ok:true });
  }));
}

module.exports = { build, registerOperations, settings, checkRelease, isNewer, validPurchaseUrl };
