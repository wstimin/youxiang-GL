'use strict';

// Runs on the Linux Compose host, never inside the web container.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const repo = 'ghcr.io/wstimin/youxiang-gl';
const sha = /^sha256:[a-f0-9]{64}$/;
const version = /^\d+\.\d+\.\d+$/;
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
const quote = s => "'" + String(s).replaceAll("'","''") + "'";

function validRelease(item) {
  return Boolean(item && typeof item.version==='string' && typeof item.from==='string' && !('image' in item) && version.test(item.version) && version.test(item.from) &&
    item.version.localeCompare(item.from,'en',{numeric:true})>0 &&
    sha.test(item.digest) && ['linux/amd64','linux/arm64'].includes(item.platform) &&
    Number.isInteger(item.schema) && item.schema>0 && Number.isInteger(item.fromSchema) && item.fromSchema>0 &&
    typeof item.compatible === 'boolean' && item.rehearsed === true && /^[a-f0-9]{40}$/.test(item.revision));
}

function runDocker(args, options={}) {
  const result = spawnSync('docker', args, {
    encoding:'utf8', timeout:options.timeout || 120000, input:options.input,
    env:{...process.env,...options.env}, maxBuffer:1024*1024, windowsHide:true
  });
  if (result.error || result.status!==0) throw new Error('Docker 操作失败');
  return result.stdout.trim();
}

// Only the fixed project's current stable tag can enter the automatic channel.
async function stableRelease(from, target, platform, request = fetch) {
  if (!version.test(from) || !version.test(target) || !['linux/amd64','linux/arm64'].includes(platform) ||
      target.localeCompare(from,'en',{numeric:true}) <= 0) return null;
  const signal = AbortSignal.timeout(13000);
  const get = async (url, headers = {}) => {
    const response = await request(url, { signal, headers, redirect:'error' });
    if (!response.ok) throw new Error('无法核对正式版本');
    return response.json();
  };
  const github = 'https://api.github.com/repos/wstimin/youxiang-GL';
  const release = await get(github + '/releases/latest');
  if (release.draft || release.prerelease || release.tag_name !== 'v' + target) return null;
  const commit = await get(github + '/commits/' + release.tag_name);
  const {token} = await get('https://ghcr.io/token?service=ghcr.io&scope=repository:wstimin/youxiang-gl:pull');
  const index = await get('https://ghcr.io/v2/wstimin/youxiang-gl/manifests/' + release.tag_name, {
    Authorization:'Bearer ' + token, Accept:'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json'
  });
  const item = index.manifests?.find(m => m.platform?.os + '/' + m.platform?.architecture === platform);
  if (!sha.test(item?.digest) || !/^[0-9a-f]{40}$/.test(commit.sha)) return null;
  return {from,version:target,revision:commit.sha,platform,digest:item.digest,
    schema:1,fromSchema:1,compatible:true,channel:'stable'};
}

function deployment(mode = 'linux') {
  if (!['linux','1panel','baota'].includes(mode)) throw new Error('未知安装类型');
  const panel = mode !== 'linux';
  const file = panel ? 'docker-compose.yml' : 'compose.production.yaml';
  return {mode,file,files:['.env',file,'backup.sh',...(panel ? ['config/app.env','config/db.env'] : ['Caddyfile'])]};
}

function host(docker=runDocker, mode=process.env.CODEMAIL_MODE || 'linux') {
  const layout = deployment(mode);
  const automatic = process.env.CODEMAIL_CHANNEL === 'stable';
  let project = '';
  const compose = (args,opts) => {
    // Panels may override the Compose project name independently of the directory.
    if (mode !== 'linux' && !project) {
      project = docker(['ps','-a','--filter','label=com.docker.compose.project.working_dir='+process.cwd(),
        '--filter','label=com.docker.compose.service=db','--format','{{.Label "com.docker.compose.project"}}']);
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new Error('无法确定面板编排项目');
    }
    return docker(['compose',...(project ? ['-p',project] : []),'-f',layout.file,...args],opts);
  };
  const sql = input => compose(['exec','-T','db','sh','-ec',
    'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],{input});
  const inspect = (object,template) => docker(['inspect','--format',template,object]);
  const image = () => inspect(compose(['ps','-q','web']),'{{.Image}}');
  const current = () => JSON.parse(compose(['exec','-T','web','wget','-qO-','http://127.0.0.1:3000/api/version']));
  const schema = () => Number(sql('SELECT schema_version FROM system_settings'));
  let candidate = null;
  const readApproval = () => {
    if (!fs.existsSync('approved-release.json')) return candidate;
    const stat = fs.lstatSync('approved-release.json');
    if (!stat.isFile() || stat.uid!==0 || (stat.mode & 0o022)) return null;
    const approval = JSON.parse(fs.readFileSync('approved-release.json','utf8'));
    return validRelease(approval) ? approval : null;
  };
  const prior = () => fs.existsSync('recovery-config/rollback.json')
    ? JSON.parse(fs.readFileSync('recovery-config/rollback.json','utf8')) : null;
  return {
    sql, readApproval, prior, schema, mode, automatic,
    async discover() {
      if (!automatic || fs.existsSync('approved-release.json')) return;
      const target = sql("SELECT release_version FROM system_settings WHERE COALESCE(check_error,'')=''");
      if (!version.test(target)) return;
      const from = current().version;
      if (target.localeCompare(from,'en',{numeric:true}) <= 0 || schema() !== 1) return;
      const platform = inspect(image(),'{{.Os}}/{{.Architecture}}');
      const cache = 'recovery-config/stable.json';
      if (fs.existsSync(cache)) {
        const stat = fs.lstatSync(cache);
        if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022)) throw new Error('版本缓存权限异常');
        const saved = JSON.parse(fs.readFileSync(cache,'utf8'));
        if (saved.target === target && saved.from === from && saved.platform === platform &&
            Date.now() - stat.mtimeMs < (saved.candidate ? 3600000 : 60000)) {
          candidate = saved.candidate;
          return;
        }
      }
      try {
        candidate = await stableRelease(from,target,platform);
      } finally {
        fs.mkdirSync('recovery-config',{recursive:true,mode:0o700});
        fs.writeFileSync(cache+'.tmp',JSON.stringify({from,target,platform,candidate}),{mode:0o600});
        fs.renameSync(cache+'.tmp',cache);
      }
    },
    preflight(operation,target) {
      const old = { ...current(), schema:schema(), image:image() };
      if (!sha.test(old.image) || !version.test(old.version) || !old.schema) throw new Error('基线无效');
      const disk = fs.statfsSync('.');
      if (disk.bavail*disk.bsize < 1024**3 + 4*Number(sql('SELECT pg_database_size(current_database())'))) throw new Error('空间不足');
      if (operation==='backup' || operation==='verify') return {old};
      const release = readApproval();
      const back = prior();
      if (sql(`SELECT count(*) FROM runtime_status WHERE service='worker'
        AND status IN ('running','idle') AND heartbeat_at>NOW()-interval '90 seconds'`)!=='1') throw new Error('预检失败');
      if (sql(`SELECT (EXISTS(SELECT 1 FROM mail_import_jobs WHERE completed_at IS NULL)
        OR EXISTS(SELECT 1 FROM mail_reconciliation WHERE status IN ('scanning','applying','requested','queued'))
        OR EXISTS(SELECT 1 FROM mail_accounts WHERE sync_locked_at IS NOT NULL OR backfill_days IS NOT NULL))::int`)!=='0') {
        throw new Error('请等待同步任务结束');
      }
      old.errors=JSON.parse(sql("SELECT COALESCE(json_agg(id),'[]') FROM mail_accounts WHERE enabled AND status='error'"));
      if (operation==='rollback') {
        if (!back || !back.compatible || !sha.test(back.image) || back.version!==target ||
            old.image!==back.installed || (back.channel !== 'stable' && (!release?.compatible || release.from!==target))) throw new Error('不允许回退');
        return {old,next:{...back,schema:old.schema},compatible:true};
      }
      if (!release || operation!=='upgrade' || target!==release.version || release.from!==old.version || release.fromSchema!==old.schema) {
        throw new Error('目标版本未通过预检');
      }
      return {old,next:release,compatible:release.compatible};
    },
    backup(old) {
      fs.mkdirSync('recovery-config',{recursive:true,mode:0o700});
      const dir = fs.mkdtempSync(path.join('recovery-config','before-'));
      if (layout.mode !== 'linux') fs.mkdirSync(path.join(dir,'config'),{mode:0o700});
      for (const file of layout.files) fs.copyFileSync(file,path.join(dir,file));
      fs.writeFileSync(path.join(dir,'baseline.json'),JSON.stringify(old));
      const output = compose(['run','--rm','-T','--no-deps','backup','sh','/usr/local/bin/backup.sh','once'],{timeout:1800000});
      const name = /\/(codevault-[A-Za-z0-9-]+\.sql\.gz)$/.exec(output)?.[1];
      if (!name || !fs.statSync(path.join('backups',name)).size) throw new Error('备份校验失败');
      return name;
    },
    verify(name) {
      if (!/^codevault-[A-Za-z0-9-]+\.sql\.gz$/.test(name)) throw new Error('无效的备份名称');
      compose(['run','--rm','-T','--no-deps','backup','sh','-ec',`
        umask 077
        scratch="cm_restore_$(date +%s)_$$"
        gzip -t "/backups/$1"
        gzip -dc "/backups/$1" > /tmp/check.sql
        createdb -U "$POSTGRES_USER" "$scratch"
        trap 'dropdb -U "$POSTGRES_USER" "$scratch"' EXIT
        psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$scratch" -f /tmp/check.sql >/dev/null
        psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$scratch" -c "SELECT count(*) FROM mail_messages; SELECT count(*) FROM aliases; SELECT count(*) FROM users"
      `,'verify',name],{timeout:1800000});
    },
    prepare(next) {
      if (next.image) {
        if (!sha.test(next.image) || inspect(next.image,'{{.Id}}')!==next.image) throw new Error('回退镜像不存在');
        return;
      }
      const ref = repo+'@'+next.digest;
      docker(['pull','--platform',next.platform,ref],{timeout:1800000});
      if (inspect(ref,'{{.Os}}/{{.Architecture}}')!==next.platform ||
          inspect(ref,'{{index .Config.Labels "org.opencontainers.image.revision"}}')!==next.revision) throw new Error('镜像平台或提交不匹配');
      if (next.channel==='stable' && (inspect(ref,'{{index .Config.Labels "io.codemail.update-contract"}}')!=='compose-v1-schema-1' ||
          inspect(ref,'{{index .Config.Labels "org.opencontainers.image.version"}}')!=='v'+next.version)) {
        throw new Error('该版本需要手动迁移');
      }
      next.image=inspect(ref,'{{.Id}}');
      if (!sha.test(next.image)) throw new Error('镜像标识无效');
    },
    switchTo(next) {
      if (!sha.test(next.image)) throw new Error('镜像无效');
      const ref = next.digest ? repo+'@'+next.digest : repo+':recovery-'+next.image.slice(7,19);
      if (!next.digest) docker(['tag',next.image,ref]);
      compose(['stop','worker']);
      compose(['up','-d','--no-deps','--force-recreate','--pull','never','--wait','--wait-timeout','85','web'],{env:{APP_IMAGE:ref}});
      compose(['up','-d','--force-recreate','--pull','never','--no-deps','worker'],{env:{APP_IMAGE:ref}});
      next.ref=ref;
    },
    async check(next,old) {
      for (let i=0;i<60;i++) {
        try {
          const worker = compose(['ps','-q','worker']);
          const started = inspect(worker,'{{.State.StartedAt}}');
          const health = JSON.parse(compose(['exec','-T','web','wget','-qO-','http://127.0.0.1:3000/health']));
          const web = current();
          if (health.ok && health.database==='ok' && ['running','idle'].includes(health.worker) &&
              Date.parse(health.heartbeat)>=Date.parse(started) && schema()===next.schema &&
              web.version===next.version && (!next.revision || web.revision===next.revision) &&
              image()===next.image && inspect(worker,'{{.Image}}')===next.image) {
            const failed=JSON.parse(sql("SELECT COALESCE(json_agg(id),'[]') FROM mail_accounts WHERE enabled AND status='error'"));
            const progress = sql(`SELECT (NOT EXISTS(SELECT 1 FROM mail_accounts WHERE enabled AND NOT pending_auth AND status<>'error')
              OR EXISTS(SELECT 1 FROM mail_accounts WHERE enabled AND last_synced_at>=${quote(started)}))::int`);
            if (progress==='1' && !failed.some(id=>!old.errors.includes(id))) return;
          }
        } catch { /* service may be restarting */ }
        await sleep(5000);
      }
      throw new Error('服务或同步进度异常');
    },
    persist(next) {
      const env=fs.readFileSync('.env','utf8');
      const line='APP_IMAGE='+next.ref;
      fs.writeFileSync('.env.maintenance',/^APP_IMAGE=/m.test(env) ? env.replace(/^APP_IMAGE=.*$/m,line) : env.trimEnd()+'\n'+line+'\n',{mode:0o600});
      fs.renameSync('.env.maintenance','.env');
    },
    saveRollback(old,next,compatible) {
      fs.writeFileSync('recovery-config/rollback.json',JSON.stringify({...old,installed:next.image,compatible,channel:next.channel}));
    },
    stop() { compose(['stop','worker','web']); }
  };
}

async function execute(job, ops, report) {
  let plan, changed=false;
  const details={};
  let step;
  const progress = label => { step=label; report('running',label,details); };
  try {
    progress('预检版本、空间与任务');
    plan=ops.preflight(job.operation,job.target);
    const {old,next,compatible}=plan;
    details.previous=old.version;
    details.schema=old.schema;
    if (next) details.targetSchema=next.schema;
    progress('备份数据库与配置');
    details.backup=ops.backup(old);
    if (job.operation!=='backup') {
      progress('在临时数据库演练恢复');
      ops.verify(details.backup);
      details.verified=true;
    }
    if (next) {
      progress('核对镜像摘要及平台');
      ops.prepare(next);
      if (ops.schema()!==old.schema) throw new Error('数据库版本已改变');
      progress('切换网页和收信服务');
      changed=true;
      ops.switchTo(next);
      progress('验证版本、数据库、心跳与同步进度');
      await ops.check(next,old);
      ops.persist(next);
      ops.saveRollback(old,next,job.operation==='upgrade' && compatible);
    }
    report('completed','完成',details);
  } catch {
    if (!changed) return report('failed',step+'失败，原版本保留',details);
    if (plan.compatible) {
      try {
        progress('恢复旧镜像');
        const actual = ops.schema();
        if (![plan.old.schema,plan.next.schema].includes(actual)) throw new Error('数据库版本异常');
        ops.switchTo(plan.old);
        await ops.check({...plan.old,schema:actual},plan.old);
        ops.persist(plan.old);
        return report('rolled_back','升级失败，旧镜像已恢复并验证',details);
      } catch { /* preserve the database and halt writes */ }
    }
    try { ops.stop(); } catch { details.stopFailed=true; }
    report('maintenance',details.stopFailed ? '无法确认服务已停止，请立即人工停写' : '需人工恢复，禁止覆盖数据库',details);
  }
}

async function tick(ops) {
  const {sql}=ops;
  try { await ops.discover?.(); } catch { console.error('未取得正式版清单，本轮不能自动升级'); }
  const approved=ops.readApproval();
  const prior=ops.prior();
  const info={mode:ops.mode,automatic:ops.automatic,version:approved?.version, digest:approved?.digest, platform:approved?.platform,
    revision:approved?.revision, from:approved?.from, rollback:prior?.compatible && (prior.channel==='stable' || (approved?.compatible && prior.version===approved.from)) ? prior.version : null};
  sql(`INSERT INTO runtime_status(service,status,detail) VALUES('maintenance','idle',${quote(JSON.stringify(info))})
       ON CONFLICT(service) DO UPDATE SET heartbeat_at=NOW(),status='idle',detail=EXCLUDED.detail`);
  // Host flock guarantees any running row here was interrupted, never replay a switch.
  sql(`UPDATE maintenance_jobs SET status='maintenance',step='执行服务中断，请核对现场',updated_at=NOW() WHERE status='running'`);
  const claimed=sql(`UPDATE maintenance_jobs SET status='running',updated_at=NOW()
    WHERE id=(SELECT id FROM maintenance_jobs WHERE status='queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING json_build_object('id',id,'operation',operation,'target',target)`);
  if (!claimed) return;
  const job=JSON.parse(claimed);
  if (!Number.isSafeInteger(job.id)) throw new Error('无效任务编号');
  await execute(job,ops,(status,step,details)=>{
    sql(`UPDATE maintenance_jobs SET status=${quote(status)}, step=${quote(step)},details=${quote(JSON.stringify(details))},updated_at=NOW() WHERE id=${job.id};
      INSERT INTO audit_logs(actor,action,target,detail) VALUES ('maintenance',${quote(job.operation+'_'+status)},'${job.id}',${quote(step)})`);
  });
}

module.exports = {execute,validRelease,tick,host,deployment,stableRelease};
if (require.main===module) {
  process.umask(0o077);
  tick(host()).catch(()=>{console.error('维护执行失败，请检查数据库、磁盘和服务状态');process.exitCode=1;});
}
