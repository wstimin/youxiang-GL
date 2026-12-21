'use strict';

const { pullCustom } = require('./custom-source');
const { SourceError } = require('./source-http');
const { graphPage, graphEndpoint } = require('./microsoft');
const { pool, decrypt, audit } = require('./lib');

function configuredEndpoint() {
  try {
    const url = new URL(process.env.MAIL_SOURCE_URL);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch {}
  return null;
}

async function pullPage(endpoint, secret, after, limit = 10) {
  if (endpoint !== configuredEndpoint()) throw new Error('接入地址已变更，请重新授权');
  const url = new URL(endpoint);
  url.searchParams.set('after', String(after));
  url.searchParams.set('limit', String(limit));
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + secret }, redirect: 'error', signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error('上游返回 HTTP ' + response.status);
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw new Error('响应过大');
    chunks.push(chunk);
  }
  const { items } = JSON.parse(Buffer.concat(chunks).toString());
  if (!Array.isArray(items) || items.length > limit) throw new Error('无效分页');
  for (const item of items) {
    if (!Number.isSafeInteger(item.uid) || item.uid <= Number(after) || typeof item.raw !== 'string' ||
        !item.raw || !Number.isFinite(Date.parse(item.receivedAt)) || Date.parse(item.receivedAt) > Date.now() + 60000) {
      throw new Error('无效邮件数据');
    }
    after = item.uid;
  }
  return items;
}

async function syncSources(processMessage, maxBytes, days = 7) {
  const {rows}=await pool.query(`SELECT s.*,m.email,m.provider FROM api_sources s JOIN mail_accounts m ON s.account_id=m.id
    WHERE m.enabled AND NOT m.pending_auth AND next_sync<=NOW() AND EXISTS(SELECT 1 FROM api_modules WHERE kind='provider' AND enabled)
    ORDER BY next_sync LIMIT 5`);
  for (const source of rows) {
    const log={actor:'api:provider',action:'sync',target:String(source.id)};
    const args=[source.id,source.revision];
    try {
      let page;
      if (source.custom_config) {
        const config=JSON.parse(decrypt(source.custom_config));
        const secret=config.auth==='none' ? '' : decrypt(source.secret_encrypted);
        page=await pullCustom(source.endpoint,config,secret,source.email,source.last_uid);
      } else if(source.endpoint===graphEndpoint) {
        page=await graphPage(source,days,maxBytes);
      } else {
        page={items:await pullPage(source.endpoint,decrypt(source.secret_encrypted),source.last_uid)};
      }
      const path='API/'+source.id;
      const folder=await pool.query(`INSERT INTO mail_folders(mail_account_id,path,selectable)
        VALUES($1,$2,FALSE) ON CONFLICT (mail_account_id,path) DO UPDATE SET updated_at=NOW() RETURNING id,path`,[source.account_id,path]);
      const aliases=await pool.query('SELECT id,address,enabled,bound_since FROM aliases WHERE mail_account_id=$1',[source.account_id]);
      for(const item of page.items) {
        const live=await pool.query(`SELECT s.id FROM api_sources s JOIN mail_accounts m ON m.id=s.account_id
          WHERE s.id=$1 AND s.revision=$2 AND m.enabled AND NOT m.pending_auth
          AND EXISTS(SELECT 1 FROM api_modules WHERE kind='provider' AND enabled)`,args);
        if(!live.rowCount) throw new SourceError('来源已变更或停用');
        const message={internalDate:new Date(item.receivedAt),uid:item.uid};
        if(item.mapped) {
          const body=Buffer.from(item.mapped.body);
          message.mapped={...item.mapped,body:body.subarray(0,maxBytes).toString()};
          message.truncated=body.length>maxBytes;
        } else {
          const raw=Buffer.from(item.raw,'base64');
          if(!raw.length) throw new Error('空邮件');
          message.source=raw.subarray(0,maxBytes);
          message.size=item.size || raw.length;
        }
        await processMessage({id:source.account_id},folder.rows[0],message,aliases.rows,'api-'+source.id);
        if(page.incremental!==false) source.last_uid=item.uid;
      }
      const result=await pool.query(`UPDATE api_sources SET last_uid=$3,last_used_at=NOW(),last_error=NULL,
        graph_cursor=$4,next_sync=CASE WHEN $5 THEN NOW() ELSE NOW()+minutes*interval '1 minute' END
        WHERE id=$1 AND revision=$2`,[...args,source.last_uid,page.cursor || null,Boolean(page.more)]);
      if(!result.rowCount) continue;
      if(source.provider==='api') await pool.query(`UPDATE mail_accounts SET status='connected',verification_status='verified',sync_status='completed',first_sync_completed=TRUE,last_error=NULL,
        last_synced_at=NOW(),last_checked_at=NOW() WHERE id=$1`,[source.account_id]);
      await audit({...log,detail:'ok'});
    } catch(error) {
      const reason=error instanceof SourceError || /^上游返回 HTTP \d+$/.test(error.message) ? error.message : '连接或数据校验失败';
      const result=await pool.query(`UPDATE api_sources SET last_error=$3,next_sync=NOW()+interval '5 minutes' WHERE id=$1 AND revision=$2`,[...args,reason]);
      if(!result.rowCount) continue;
      if(source.provider==='api') await pool.query(`UPDATE mail_accounts SET status='error',sync_status='failed',last_error=$2,last_checked_at=NOW() WHERE id=$1`,[source.account_id,reason]);
      await audit({...log,detail:reason});
    }
  }
}

module.exports = { configuredEndpoint, pullPage, syncSources };
