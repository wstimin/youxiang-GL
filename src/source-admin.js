'use strict';

const {pool,encrypt,decrypt,normalizeEmail,validEmail,transaction,audit,extractClientIp}=require('./lib');
const {parseConfig,pullCustom}=require('./custom-source');
const {endpointFor,SourceError}=require('./source-http');
const {graphEndpoint}=require('./microsoft');

function registerCustomSources(app,adminApi) {
  const base='/api/admin/integrations/provider/custom';
  async function getSource(id) {
    if(!/^[1-9]\d{0,17}$/.test(String(id))) return null;
    const result=await pool.query(`SELECT s.*,m.email FROM api_sources s JOIN mail_accounts m ON m.id=s.account_id
      WHERE s.id=$1 AND s.custom_config IS NOT NULL`,[id]);
    return result.rows[0];
  }
  app.get(base+'/:id',...adminApi(async(req,res)=>{
    const source=await getSource(req.params.id);
    if(!source) return res.status(404).json({error:'自定义来源不存在'});
    const {id,name,account_id,endpoint,minutes,revision}=source;
    res.json({id,name,account_id,endpoint,minutes,revision,config:JSON.parse(decrypt(source.custom_config))});
  }));

  async function configure(req,res,test) {
    const input=req.body || {};
    const old=input.id!=null ? await getSource(input.id) : null;
    if(input.id!=null && (!old || old.revision!==input.revision)) return res.status(409).json({error:'来源已变更，请刷新后重试'});
    const name=String(input.name || '').trim(), minutes=Number(input.minutes);
    if(!name || name.length>80 || !Number.isInteger(minutes) || minutes<1 || minutes>1440) {
      return res.status(400).json({error:'请填写服务商名称及 1 至 1440 分钟的同步间隔'});
    }
    let account=old?.account_id || input.account;
    let email=old?.email;
    if(!old && account) {
      if(!/^[1-9]\d{0,17}$/.test(String(account))) return res.status(400).json({error:'母邮箱无效'});
      email=(await pool.query('SELECT email FROM mail_accounts WHERE id=$1 AND NOT pending_auth',[account])).rows[0]?.email;
    } else if(!old) {
      email=normalizeEmail(input.email);
      if((await pool.query('SELECT id FROM mail_accounts WHERE email=$1',[email])).rowCount) {
        return res.status(409).json({error:'母邮箱已存在，请从列表中选择'});
      }
    }
    if(!email || !validEmail(email) || email.length>254) return res.status(400).json({error:'请选择已授权的母邮箱，或填写新母邮箱地址'});
    let config,endpoint,secret,page;
    try {
      config=parseConfig(input.config);
      endpoint=endpointFor(input.endpoint);
      if(endpoint===graphEndpoint) throw new SourceError('此地址请使用 Microsoft Graph 专用入口');
      secret=config.auth==='none' ? '' : String(input.secret || '').trim();
      if(old && config.auth!=='none' && !secret) {
        const prior=JSON.parse(decrypt(old.custom_config));
        if(endpoint!==old.endpoint || config.auth!==prior.auth || config.authName!==prior.authName) {
          throw new SourceError('修改接口地址或认证方式后，请重新填写凭据');
        }
        secret=decrypt(old.secret_encrypted);
      }
      page=await pullCustom(endpoint,config,secret,email,0,1);
    } catch(error) {
      return res.status(400).json({error:error instanceof SourceError ? error.message : '连接失败，请检查地址、认证方式和网络'});
    }
    const record=(action,target,db)=>audit({actor:'user:'+req.admin.id,action:'provider_'+action,target:String(target),ip:extractClientIp(req)},db);
    if(test) {
      await record('tested',old?.id || 'custom');
      return res.json({ok:true,count:page.items.length,incremental:page.incremental});
    }
    try {
      const id=await transaction(async db=>{
        if(!account) {
          const created=await db.query(`INSERT INTO mail_accounts(email,provider,app_password_encrypted,host,port,status)
            VALUES ($1,'api','','API',443,'connected') RETURNING id`,[email]);
          account=created.rows[0].id;
        }
        const values=[name,endpoint,minutes,secret ? encrypt(secret) : '',encrypt(JSON.stringify(config))];
        const saved=old ? await db.query(`UPDATE api_sources SET name=$1,endpoint=$2,minutes=$3,secret_encrypted=$4,
            custom_config=$5,revision=revision+1,next_sync=NOW(),last_error=NULL,
            last_uid=CASE WHEN endpoint=$2 THEN last_uid ELSE 0 END
            WHERE id=$6 AND revision=$7 RETURNING id`,[...values,old.id,old.revision])
          : await db.query(`INSERT INTO api_sources(name,endpoint,minutes,secret_encrypted,custom_config,account_id)
            VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,[...values,account]);
        if(!saved.rowCount) return null;
        const sourceId=saved.rows[0].id;
        await record(old?'edited':'connected',sourceId,db);
        return sourceId;
      });
      if(!id) return res.status(409).json({error:'来源已变更，请刷新后重试'});
      res.status(old?200:201).json({ok:true,id,account});
    } catch(error) {
      if(error.code==='23505') return res.status(409).json({error:'母邮箱或接入地址重复，请检查已有来源'});
      throw error;
    }
  }
  app.post(base+'/test',...adminApi((req,res)=>configure(req,res,true)));
  app.post(base,...adminApi((req,res)=>configure(req,res,false)));
  app.post(base+'/:id/sync',...adminApi(async(req,res)=>{
    const source=await getSource(req.params.id);
    if(!source) return res.status(404).json({error:'自定义来源不存在'});
    const updated=await pool.query(`UPDATE api_sources SET next_sync=NOW() WHERE id=$1
      AND EXISTS(SELECT 1 FROM mail_accounts WHERE id=account_id AND enabled AND NOT pending_auth)
      AND EXISTS(SELECT 1 FROM api_modules WHERE kind='provider' AND enabled)`,[source.id]);
    if(!updated.rowCount) return res.status(409).json({error:'请先启用第三方 API 模块和母邮箱'});
    await audit({actor:'user:'+req.admin.id,action:'provider_queued',target:String(source.id),ip:extractClientIp(req)});
    res.json({ok:true});
  }));
}
module.exports={registerCustomSources};
