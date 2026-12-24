'use strict';

const { timingSafeEqual } = require('node:crypto');
const path = require('node:path');
const { pool, transaction, applyMailRetention, normalizeEmail, validEmail, hashPassword, extractClientIp } = require('./lib');

const panels = { '1panel':'1Panel', baota:'宝塔' };

function panelSetup() {
  return Object.hasOwn(panels, process.env.INSTALL_MODE);
}

function registerSetup(app, { adminNetwork, noStore, rateLimit }) {
  if (!panelSetup()) return;
  const panel = panels[process.env.INSTALL_MODE];
  let finished = false;
  async function pending() {
    if (!finished) {
      const result = await pool.query('SELECT EXISTS (SELECT 1 FROM users) OR setup_domain IS NOT NULL AS done FROM system_settings');
      finished = Boolean(result.rows[0]?.done);
    }
    return !finished;
  }

  app.use(async (req, res, next) => {
    if (req.path === '/health' || req.path === '/api/version' || req.path === '/setup' || req.path.startsWith('/api/setup/')) return next();
    if (!await pending()) return next();
    noStore(res);
    if (req.path === '/admin') return res.sendStatus(404);
    if (req.method === 'GET' && ['/', '/admin/login'].includes(req.path)) return res.redirect('/setup');
    res.status(503).json({ error:'请先完成安装' });
  });

  async function guard(req, res, next) {
    noStore(res);
    if (!await pending()) return res.sendStatus(404);
    if (process.env.NODE_ENV === 'production' && !req.secure) {
      return res.status(403).send('请先在面板设置 HTTPS 反向代理并传递 X-Forwarded-Proto。');
    }
    next();
  }
  app.get('/setup', adminNetwork, guard, (_req,res) => res.sendFile(path.join(__dirname, 'setup.html')));
  app.get('/api/setup/status', adminNetwork, guard, async (req,res) => {
    const { rows } = await pool.query(`SELECT service FROM runtime_status
      WHERE heartbeat_at > NOW() - interval '90 seconds' AND service IN ('worker','maintenance') AND status IN ('running','idle')`);
    const live = name => rows.some(row => row.service === name);
    res.json({ panel, database:true, worker:live('worker'), maintenance:live('maintenance') });
  });
  app.post('/api/setup/finish', adminNetwork, guard, async (req,res) => {
    if (!req.is('application/json') || (req.headers.origin && req.headers.origin !== req.protocol + '://' + req.headers.host)) {
      return res.status(403).json({ error:'请从当前站点打开安装页' });
    }
    if (!rateLimit('setup:' + extractClientIp(req), 10, 15 * 60000).allowed) return res.status(429).json({ error:'尝试过多，请稍后重试' });
    const { code, email, password, domain, retention } = req.body || {};
    const key = process.env.SETUP_KEY || '';
    if (!/^[a-f0-9]{48}$/.test(key) || typeof code !== 'string' || !/^[a-f0-9]{48}$/.test(code) ||
        !timingSafeEqual(Buffer.from(key), Buffer.from(code))) {
      return res.status(403).json({ error:'安装码不正确，请查看安装目录中的 config/app.env 文件' });
    }
    if (typeof email !== 'string' || email.length > 254 || !validEmail(email) ||
        typeof password !== 'string' || password.length < 8 || password.length > 256 ||
        !Number.isInteger(retention) || retention < 1 || retention > 30) {
      return res.status(400).json({ error:'请检查管理员邮箱、密码和保留天数' });
    }
    if (typeof domain !== 'string' || domain !== req.headers.host?.toLowerCase() ||
        !/^[a-z0-9.-]+(?::\d{1,5})?$/.test(domain)) return res.status(400).json({ error:'域名与请求不一致，请核对反向代理的 Host 设置' });

    const hash = await hashPassword(password);
    const installed = await transaction(async db => {
      const lock = await db.query('SELECT setup_domain FROM system_settings FOR UPDATE');
      if (!lock.rowCount || lock.rows[0].setup_domain || (await db.query('SELECT 1 FROM users LIMIT 1')).rowCount) return false;
      await db.query('INSERT INTO users(email,password_hash) VALUES ($1,$2)', [normalizeEmail(email), hash]);
      await db.query('UPDATE system_settings SET setup_domain=$1, retention_days=$2', [domain, retention]);
      await applyMailRetention(db);
      await db.query("INSERT INTO audit_logs(actor,action,detail) VALUES ('system','panel_setup',$1)", [panel]);
      return true;
    });
    finished = true;
    if (!installed) return res.status(409).json({ error:'已完成安装，请登录' });
    res.json({ ok:true });
  });
}

module.exports = { panelSetup, registerSetup };
