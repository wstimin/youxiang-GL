'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {execute,validRelease,tick,host} = require('../scripts/maintenance.cjs');
const operations = require('node:fs').readFileSync('public/operations.js', 'utf8');

test('one update check waits for host approval before offering a single install action', async () => {
  const config = {available:true, version:'1.2.2', release_version:'1.2.3', jobs:[], executor:{automatic:true}};
  const calls = [], progress = [], results = [];
  const context = {
    AbortSignal, config, progress, results, dialog:{isConnected:true}, escapeHtml:String,
    document:{querySelectorAll:()=>[]},
    setTimeout: (fn,ms) => { if (ms === 2500) fn(); },
    api:async (path,opts)=>{
      calls.push([path,opts.method]);
      if (path.endsWith('/check')) return {};
      if (path.endsWith('/maintenance')) {
        assert.deepEqual(JSON.parse(opts.body),{operation:'upgrade',target:'1.2.3'});
        return {id:'42'};
      }
      return calls.length===2 ? config : {...config, executor:{automatic:true, from:'1.2.2',version:'1.2.3'}};
    }
  };
  const vm = require('node:vm');
  await vm.runInNewContext(operations + `
    updateDialog = () => dialog;
    renderMaintenance = () => {};
    showProgress = (d,t,s,value) => progress.push(value);
    showUpdate = (d,t,s,options) => results.push(options);
    checkForUpdates();
  `, context);
  assert.deepEqual(progress,[10,60]);
  assert.equal(results.length,1);
  assert.equal(results[0].label,'立即更新');
  assert.deepEqual(calls.map(([path])=>path),['/api/admin/system/check','/api/admin/system','/api/admin/system']);
  await results[0].action();
  assert.deepEqual(calls.filter(([,method])=>method==='POST').map(([path])=>path),['/api/admin/system/check','/api/admin/maintenance']);
  for (const executor of [null,{automatic:false}]) {
    context.executor = executor;
    await vm.runInNewContext('prepareRelease(dialog,{...config,executor});',context);
    assert.equal(results.at(-1).action,null);
  }
});

function simulateUpdate(operation = 'upgrade') {
  const timers = [];
  let reloads = 0;
  let reply;
  const job = { id: '41', target: '1.1.0', operation, status: 'queued' };
  const context = {
    AbortSignal, job,
    api: async () => { if (!reply) throw new Error('service restarting'); return reply; },
    setTimeout: callback => timers.push(callback),
    document: { querySelector: () => null }, toastMessage() {},
    location: { reload() { reloads++; } }
  };
  const progress = context.progress = [];
  require('node:vm').runInNewContext(operations + '\nshowProgress = (d,t,s,value) => progress.push(value); followMaintenance(job);', context);
  return {
    progress,
    async poll(status, changes = {}, version = job.target) {
      reply = status && { jobs: [{ ...job, status, ...changes }], version };
      const next = timers.shift();
      assert.ok(next, 'expected a pending timer');
      await next();
      return reloads;
    },
    pending: () => timers.length
  };
}

test('update waits for the running target version after reconnection and reloads once', async () => {
  const update = simulateUpdate();
  assert.equal(await update.poll('running',{step:'备份数据库与配置'}), 0);
  assert.equal(await update.poll('running',{step:'切换网页和收信服务'}), 0);
  assert.equal(await update.poll(null), 0);
  assert.equal(await update.poll('completed', {}, '1.0.2'), 0);
  assert.equal(await update.poll('completed'), 0);
  assert.equal(await update.poll(), 1);
  assert.deepEqual(update.progress,[5,20,70,70,95,100]);
  assert.equal(update.pending(), 0);
});

test('failed, unrelated and non-upgrade tasks never reload the admin page', async () => {
  for (const [status, changes, operation] of [
    ['failed'], ['rolled_back'], ['maintenance'],
    ['completed', { id: '42' }], ['completed', { target: '2.0.0' }],
    ['completed', {}, 'backup'], ['completed', {}, 'verify'], ['completed', {}, 'rollback']
  ]) {
    const update = simulateUpdate(operation);
    assert.equal(await update.poll(status, changes), 0);
    assert.equal(update.pending(), 0);
  }
});

const approved = {
  from:'1.0.2',version:'1.0.10',platform:'linux/amd64',digest:'sha256:'+'b'.repeat(64),
  revision:'f'.repeat(40),schema:2,fromSchema:1,rehearsed:true,compatible:true
};

test('host accepts only pinned, rehearsed, forward release manifests',()=>{
  assert.ok(validRelease(approved));
  for (const change of [{digest:'latest'},{version:'1.0.1'},{revision:''},{platform:'unknown'},
    {image:'example'},{rehearsed:false},{compatible:null},{schema:0}]) {
    assert.equal(validRelease({...approved,...change}),false);
  }
});

test('host pins image and waits for web before starting worker',()=>{
  const commands=[];
  const fake=(args,opts)=>{
    commands.push([args.join(' '),opts]);
    if (args[0]==='inspect') {
      if (args[2].includes('Architecture')) return approved.platform;
      if (args[2].includes('Labels')) return approved.revision;
      return 'sha256:'+'a'.repeat(64);
    }
    return '';
  };
  const ops=host(fake);
  const next={...approved};
  ops.prepare(next);
  ops.switchTo(next);
  assert.match(commands[0][0],/ghcr.io\/wstimin\/youxiang-gl@sha256:/);
  assert.match(commands.at(-2)[0],/--pull never --wait .* web$/);
  assert.match(commands.at(-1)[0],/--pull never .*worker$/);
  assert.equal(commands.at(-1)[1].env.APP_IMAGE,next.ref);
  assert.throws(()=>ops.prepare({...approved,revision:'a'.repeat(40)}),/提交/);
  assert.throws(()=>ops.verify('../x.gz'),/备份名称/);
  ops.verify('codevault-fixture.sql.gz');
  assert.match(commands.at(-1)[0],/createdb.*scratch/);
  assert.match(commands.at(-1)[0],/dropdb.*scratch/);
});

async function simulate({fail='',operation='upgrade',compatible=true,brokenRollback=false,dbSchema=2}={}) {
  const calls=[];
  const reports=[];
  const action = step=>{
    calls.push(step);
    if (step===fail) throw new Error(step);
  };
  const old={version:'1.0.2',schema:1};
  const next={...approved};
  let switched=false;
  const ops={
    preflight(){
      action('preflight');
      return {old,next:['upgrade','rollback'].includes(operation)?next:null,compatible};
    },
    backup(){action('backup');return 'fixture.sql.gz';},
    verify(){action('verify');},
    prepare(){action('prepare');},
    schema(){return switched?dbSchema:old.schema;},
    switchTo(build){switched=true;action('switch:'+build.version);},
    async check(build){
      action('health:'+build.version);
      if (brokenRollback && build.version===old.version) throw new Error('rollback failed');
    },
    persist(build){action('persist:'+build.version);},
    saveRollback(_old,_next,allowed){action('rollback:'+allowed);},
    stop(){action('stop');}
  };
  await execute({operation,target:next.version},ops,(status,step,details)=>reports.push({status,step,...details}));
  return {calls,...reports.at(-1)};
}

test('backup, isolated verification, upgrade and manual rollback run distinct stages',async()=>{
  assert.deepEqual((await simulate({operation:'backup'})).calls,['preflight','backup']);
  assert.deepEqual((await simulate({operation:'verify'})).calls,['preflight','backup','verify']);
  const upgrade=await simulate();
  assert.equal(upgrade.status,'completed');
  assert.ok(upgrade.verified);
  assert.deepEqual(upgrade.calls,['preflight','backup','verify','prepare','switch:1.0.10','health:1.0.10','persist:1.0.10','rollback:true']);
  assert.equal((await simulate({operation:'rollback'})).calls.at(-1),'rollback:false');
});

test('preflight, export, restore or download failure never switches the running image',async()=>{
  for (const fail of ['preflight','backup','verify','prepare']) {
    const result=await simulate({fail});
    assert.equal(result.status,'failed');
    assert.equal(result.calls.at(-1),fail);
  }
});

test('missing worker or stalled sync rolls back only with compatible verified schema',async()=>{
  const fail='health:1.0.10';
  const result=await simulate({fail});
  assert.equal(result.status,'rolled_back');
  assert.deepEqual(result.calls.slice(-3),['switch:1.0.2','health:1.0.2','persist:1.0.2']);
  for(const option of [{compatible:false},{brokenRollback:true},{dbSchema:9}]) {
    const failed=await simulate({fail,...option});
    assert.equal(failed.status,'maintenance');
    assert.equal(failed.calls.at(-1),'stop');
  }
});

test('host flags interrupted running jobs without repeating them',async()=>{
  const calls=[];
  await tick({readApproval:()=>null,prior:()=>null,sql:s=>{calls.push(s);return '';}});
  assert.match(calls[0],/heartbeat_at/);
  assert.match(calls[1],/SET status='maintenance'.*WHERE status='running'/);
  assert.match(calls[2],/WHERE status='queued'/);
});
