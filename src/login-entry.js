'use strict';

const {pool,transaction,audit,extractClientIp}=require('./lib');

const defaultPath='/admin/login';
const reserved=new Set(['admin','api','assets','setup','health','microsoft-callback']);
function normalizePath(input) {
  if (typeof input!=='string') return null;
  const suffix=input.trim().replace(/^\//,'');
  if (suffix==='admin/login') return defaultPath;
  if (!/^[a-zA-Z0-9_\-\p{Script=Han}]{1,64}$/u.test(suffix) || reserved.has(suffix.toLowerCase())) return null;
  return '/'+suffix;
}

async function currentPath() {
  const {rows}=await pool.query('SELECT login_path FROM system_settings');
  return rows[0].login_path;
}

async function changePath(path,previous,actor,ip) {
  const next=normalizePath(path);
  if (!next) return {status:400,error:'后缀请用 1 至 64 个汉字、字母、数字、短横线或下划线，并避开系统路径'};
  return transaction(async db=>{
    const {rows:[current]}=await db.query('SELECT login_path FROM system_settings FOR UPDATE');
    if (previous!==undefined && previous!==current.login_path) {
      return {status:409,error:'入口已在其他窗口修改，请刷新后重试'};
    }
    if (current.login_path!==next) {
      await db.query('UPDATE system_settings SET login_path=$1',[next]);
      await db.query('DELETE FROM login_challenges');
      await audit({actor,action:next===defaultPath?'login_path_reset':'login_path_changed',ip},db);
    }
    return {loginPath:next};
  });
}

// Both password and second-factor requests must use the current entry.
async function checkLoginEntry(req,res,next) {
  res.set('Cache-Control','no-store');
  const supplied=req.body?.loginPath ?? defaultPath;
  if (supplied!==await currentPath()) return res.sendStatus(404);
  next();
}

function registerLoginEntry(app,adminApi,adminNetwork,sendEntry) {
  app.patch('/api/admin/login-path',...adminApi(async(req,res)=>{
    const {path,previous}=req.body || {};
    if (typeof previous!=='string') return res.status(400).json({error:'请刷新后重新设置入口'});
    const result=await changePath(path,previous,'user:'+req.admin.id,extractClientIp(req));
    res.status(result.status || 200).json(result);
  }));
  app.get([defaultPath,'/:entry'],async(req,res,next)=>{
    res.set('Cache-Control','no-store');
    const requested=req.params.entry===undefined ? req.path.replace(/\/$/,'') : '/'+req.params.entry;
    if (normalizePath(requested)!==requested || requested!==await currentPath()) return res.sendStatus(404);
    next();
  },adminNetwork,sendEntry);
}

async function command(args) {
  const [action,value]=args;
  if (action==='show' && args.length===1) return currentPath();
  if ((action==='reset' && args.length===1) || (action==='set' && args.length===2)) {
    const result=await changePath(action==='reset'?defaultPath:value,undefined,'system');
    if(result.error) throw new Error(result.error);
    return result.loginPath;
  }
  throw new Error('用法 node src/login-entry.js show | reset | set <后缀>');
}

if (require.main===module) {
  command(process.argv.slice(2)).then(path=>console.log(path)).catch(error=>{
    console.error(error.message);
    process.exitCode=1;
  }).finally(()=>pool.end());
}
module.exports={registerLoginEntry,checkLoginEntry,command};
