'use strict';

const crypto = require('node:crypto');
const { pool, encrypt, decrypt, randomToken, digest, audit, validEmail, normalizeEmail } = require('./lib');
const { mailProviders } = require('./mailboxes');

const authority = 'https://login.microsoftonline.com/common/oauth2/v2.0/';
const graphRoot = 'https://graph.microsoft.com/v1.0/me';
const graphEndpoint = graphRoot + '/mailFolders/inbox/messages/delta';
const permissions = {
  imap: 'offline_access https://outlook.office.com/IMAP.AccessAsUser.All',
  graph: 'offline_access https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.Read'
};

async function config() {
  const { MS_CLIENT_ID: client_id, MS_CLIENT_SECRET: client_secret } = process.env;
  const DOMAIN = process.env.DOMAIN || (await pool.query('SELECT setup_domain FROM system_settings')).rows[0]?.setup_domain;
  if (!client_id || !client_secret || !/^[a-z0-9.-]+(?::\d+)?$/i.test(DOMAIN || '')) return null;
  return { client_id, client_secret, redirect_uri:`https://${DOMAIN}/microsoft-callback` };
}

async function exchange(kind, fields) {
  const app = await config();
  if (!app) throw new Error('未配置 Microsoft OAuth');
  const response = await fetch(authority + 'token', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(15000),
    body:new URLSearchParams({ ...app, scope:permissions[kind], ...fields })
  });
  if (!response.ok) throw new Error('Microsoft 授权已失效或连接失败，请重新授权');
  const data = await response.json();
  if (!data.access_token || !(data.refresh_token || fields.refresh_token)) throw new Error('Microsoft 缺少离线授权');
  return {
    access:data.access_token,
    refresh:encrypt(data.refresh_token || fields.refresh_token),
    expires:new Date(Date.now() + Number(data.expires_in || 3600) * 1000)
  };
}

async function accessFor(row, kind) {
  if (row.oauth_access && new Date(row.oauth_expires).getTime() > Date.now()+120000) return decrypt(row.oauth_access);
  const graph = kind === 'graph';
  const previous = graph ? row.secret_encrypted : row.oauth_refresh;
  const auth = await exchange(kind, {grant_type:'refresh_token', refresh_token:decrypt(previous)});
  const table = graph ? 'api_sources' : 'mail_accounts';
  const column = graph ? 'secret_encrypted' : 'oauth_refresh';
  const changed = await pool.query(`UPDATE ${table} SET ${column}=$1,oauth_access=$2,oauth_expires=$3 WHERE id=$4 AND ${column}=$5`,
    [auth.refresh,encrypt(auth.access),auth.expires,row.id,previous]);
  if (!changed.rowCount) throw new Error('授权已更改，请重试');
  if (!graph) row.oauth_refresh = auth.refresh;
  return auth.access;
}

async function graphRequest(url, access) {
  const target = new URL(url);
  if (target.origin !== 'https://graph.microsoft.com' || !target.pathname.startsWith('/v1.0/me')) throw new Error('无效的 Microsoft 分页地址');
  const response = await fetch(target, {
    redirect:'error', signal:AbortSignal.timeout(20000),
    headers:{ Authorization:'Bearer ' + access, Prefer:'odata.maxpagesize=10' }
  });
  if (!response.ok) throw new Error('上游返回 HTTP ' + response.status);
  return response;
}

async function graphPage(source, days, maxBytes) {
  const token = await accessFor(source,'graph');
  const start = new URL(graphEndpoint);
  start.searchParams.set('$select','id,receivedDateTime');
  start.searchParams.set('$filter','receivedDateTime ge ' + new Date(Date.now()-days*86400000).toISOString());
  const data = await (await graphRequest(decrypt(source.graph_cursor) || start,token)).json();
  const next = data['@odata.nextLink'] || data['@odata.deltaLink'];
  if (!Array.isArray(data.value) || !next || data.value.length>50) throw new Error('无效的 Microsoft 响应');
  const items = [];
  let uid = Number(source.last_uid);
  for (const mail of data.value) {
    if (mail['@removed']) continue;
    if (!mail.id || !Number.isFinite(Date.parse(mail.receivedDateTime))) throw new Error('邮件元数据无效');
    const result = await graphRequest(graphRoot + '/messages/' + encodeURIComponent(mail.id) + '/$value', token);
    const chunks = [];
    let size = 0;
    for await (const chunk of result.body) {
      chunks.push(chunk.subarray(0,maxBytes-size));
      size += chunk.length;
      if (size > maxBytes) break;
    }
    items.push({ uid:++uid, receivedAt:mail.receivedDateTime, raw:Buffer.concat(chunks), size });
  }
  return {items, cursor:encrypt(next), more:Boolean(data['@odata.nextLink'])};
}

function registerMicrosoft(app, adminApi, testImap) {
  app.post('/api/admin/microsoft/start', ...adminApi(async (req,res) => {
    const appConfig = await config();
    if (!appConfig) return res.status(409).json({error:'请在 Web 和 Worker 配置 DOMAIN、MS_CLIENT_ID 和 MS_CLIENT_SECRET'});
    const email = normalizeEmail(req.body.email);
    const kind = req.body.kind;
    if (!validEmail(email) || !Object.hasOwn(permissions,kind)) return res.status(400).json({error:'邮箱或授权类型无效'});
    const account = (await pool.query('SELECT id,provider FROM mail_accounts WHERE email=$1',[email])).rows[0];
    if (kind === 'graph' && !account) return res.status(409).json({error:'请先选择已接入的母邮箱'});
    if (kind === 'imap' && account && account.provider !== 'outlook') return res.status(409).json({error:'此地址已绑定其他服务商'});
    const verifier = randomToken(48);
    const state = randomToken(32);
    await pool.query(`INSERT INTO oauth_requests(state_hash,session_hash,email,verifier,expires_at,kind,account_id)
      VALUES($1,$2,$3,$4,NOW()+interval '10 minutes',$5,$6)`,
      [digest(state),digest(req.sessionToken),email,encrypt(verifier),kind,account?.id || null]);
    const params = new URLSearchParams({
      client_id:appConfig.client_id, redirect_uri:appConfig.redirect_uri, response_type:'code', response_mode:'fragment',
      scope:permissions[kind], login_hint:email, state, code_challenge_method:'S256',
      code_challenge:crypto.createHash('sha256').update(verifier).digest('base64url')
    });
    res.json({ url:authority + 'authorize?' + params });
  }));

  app.post('/api/admin/microsoft/finish', ...adminApi(async (req,res) => {
    const { rows:[request] } = await pool.query(`DELETE FROM oauth_requests
      WHERE state_hash=$1 AND session_hash=$2 AND expires_at>NOW() RETURNING *`,
      [digest(String(req.body.state || '')),digest(req.sessionToken)]);
    if (!request || !req.body.code) return res.status(400).json({error:'授权已取消、已使用或过期'});
    const { kind, email, account_id } = request;
    try {
      const auth = await exchange(kind,{grant_type:'authorization_code', code:req.body.code, code_verifier:decrypt(request.verifier)});
      const params = [email,auth.refresh,encrypt(auth.access),auth.expires];
      if (kind === 'imap') {
        await testImap({email,accessToken:auth.access,...mailProviders.outlook});
        if (account_id) {
          const result = await pool.query(`UPDATE mail_accounts SET oauth_refresh=$2,oauth_access=$3,oauth_expires=$4,
            pending_auth=FALSE,app_password_encrypted='',next_retry_at=NULL,sync_requested_at=NOW(),last_error=NULL
            WHERE email=$1 AND id=$5 AND provider='outlook'`,[...params,account_id]);
          if (!result.rowCount) throw new Error('绑定已变更');
        } else {
          await pool.query(`INSERT INTO mail_accounts(email,oauth_refresh,oauth_access,oauth_expires,provider,host,app_password_encrypted)
            VALUES($1,$2,$3,$4,'outlook',$5,'')`,[...params,mailProviders.outlook.host]);
        }
      } else {
        const identity = await (await graphRequest(graphRoot+'?$select=mail,userPrincipalName',auth.access)).json();
        if (![identity.mail,identity.userPrincipalName].map(normalizeEmail).includes(email)) throw new Error('账户不符');
        await pool.query(`INSERT INTO api_sources(name,secret_encrypted,oauth_access,oauth_expires,account_id,endpoint,minutes)
          VALUES($1,$2,$3,$4,$5,$6,5) ON CONFLICT(account_id,endpoint) DO UPDATE SET
          secret_encrypted=$2,oauth_access=$3,oauth_expires=$4,next_sync=NOW(),last_error=NULL,graph_cursor=NULL`,
          ['Microsoft Graph · '+email,...params.slice(1),account_id,graphEndpoint]);
      }
    } catch {
      return res.status(400).json({error:'授权失败，请核对登录邮箱、应用权限及服务商连接'});
    }
    await audit({actor:'user:'+req.admin.id,action:'microsoft_'+kind+'_connected',target:email});
    res.json({ok:true});
  }));

  app.delete('/api/admin/microsoft/:id', ...adminApi(async (req,res) => {
    const result = await pool.query(`UPDATE mail_accounts SET oauth_refresh=NULL, oauth_access=NULL,
      oauth_expires=NULL,enabled=FALSE,pending_auth=TRUE,status='pending_auth' WHERE id=$1 AND oauth_refresh IS NOT NULL`,[req.params.id]);
    if (!result.rowCount) return res.status(404).json({error:'未找到本地授权'});
    await audit({actor:'user:'+req.admin.id,action:'microsoft_disconnected',target:req.params.id});
    res.json({ok:true});
  }));
}

module.exports = { registerMicrosoft, graphEndpoint, graphPage, accessFor };
