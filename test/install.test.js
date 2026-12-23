'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { PGlite } = require('@electric-sql/pglite');
const { panelFiles } = require('../scripts/package-panels.cjs');
const { stableRelease, host, deployment } = require('../scripts/maintenance.cjs');
const { version } = require('../package.json');
const yaml = require('yaml');

test('panel artifacts have separate entry points, isolated storage and no public database or Docker control', () => {
  const one = panelFiles('1panel');
  const bt = panelFiles('baota');
  const meta = yaml.parse(one['data.yml']).additionalProperties;
  assert.equal(meta.key,'codemail');
  assert.ok(one['logo.png'].length > 100);
  assert.ok(!one['install.sh'] && bt['install.sh'] && !bt['data.yml']);
  const fields = yaml.parse(one[version+'/data.yml']).additionalProperties.formFields;
  assert.equal(fields.find(f=>f.envKey==='APP_IMAGE').default,'ghcr.io/wstimin/youxiang-gl:v'+version);
  for (const [files,prefix] of [[one,version+'/'],[bt,'']]) {
    const compose = yaml.parse(files[prefix+'docker-compose.yml']);
    const {web,worker,db,backup,caddy} = compose.services;
    assert.ok(!caddy && !db.ports && !backup.ports && !worker.ports);
    assert.match(web.ports[0],/^127\.0\.0\.1:/);
    assert.equal(web.image,worker.image);
    assert.equal(JSON.parse(files[prefix+'image/package.json']).version,version);
    assert.ok(files[prefix+'image/src/setup.html'] && files[prefix+'image/public/setup.js']);
    assert.ok(files[prefix+'image/src/login-entry.js']);
    assert.ok(files[prefix+'image/src/imap-sessions.js']);
    assert.ok(files[prefix+'build-image.sh'].includes(':v'+version));
    assert.equal(worker.env_file,'./config/app.env');
    assert.equal(backup.env_file,'./config/db.env');
    assert.ok(db.volumes.includes('./data:/var/lib/postgresql/data'));
    assert.ok(files[prefix+'scripts/init.sh'] && files[prefix+'scripts/maintenance.cjs']);
    assert.doesNotMatch(JSON.stringify(compose),/docker\.sock|privileged|Caddyfile/);
    assert.equal(Boolean(compose.networks['1panel-network']),Boolean(prefix));
    assert.ok(!files[prefix+'.env'] && !files[prefix+'config/app.env']);
  }
  const linux = fs.readFileSync('deploy.sh','utf8');
  assert.match(linux,/prompt_secret "Initial administrator password/);
  assert.match(linux,/sh .\/install-maintenance.sh linux/);
  assert.doesNotMatch(linux,/SETUP_KEY|INSTALL_MODE=/);
});

test('panel setup is authenticated, transactional, and unavailable after initialization or on Linux', async t=>{
  Object.assign(process.env,{MASTER_KEY_HEX:randomBytes(32).toString('hex'),TOKEN_PEPPER_HEX:randomBytes(32).toString('hex'),
    SETUP_KEY:randomBytes(24).toString('hex'), NODE_ENV:'production',TRUST_PROXY:'1'});
  const {pool,initDatabase,verifyPassword} = require('../src/lib');
  const db = new PGlite();
  t.after(()=>db.close());
  const query = pool.query = async(sql,args)=>{
    if(!args && sql.includes(';')) return db.exec(sql);
    const r=await db.query(sql,args);
    return {rows:r.rows,rowCount:r.rows.length || r.affectedRows};
  };
  pool.connect=async()=>({query,release(){}});
  await initDatabase();
  for (const mode of ['linux','1panel','baota']) {
    process.env.INSTALL_MODE=mode;
    await query('DELETE FROM users; UPDATE system_settings SET setup_domain=NULL;');
    delete require.cache[require.resolve('../src/server')];
    const app=require('../src/server');
    const server=app.listen(0,'127.0.0.1');
    await once(server,'listening');
    try {
      const root='http://127.0.0.1:'+server.address().port;
      const domain=new URL(root).host;
      const headers={'X-Forwarded-Proto':'https','Content-Type':'application/json',Origin:'https://'+domain};
      const get=p=>fetch(root+p,{headers,redirect:'manual'});
      const body={domain,email:'setup@example.test',password:randomBytes(14).toString('hex'),code:process.env.SETUP_KEY,retention:12};
      const send=(patch={},extra={})=>fetch(root+'/api/setup/finish',{method:'POST',headers:{...headers,...extra},body:JSON.stringify({...body,...patch})});
      if(mode==='linux'){
        assert.equal((await get('/setup')).status,404);
        assert.equal((await send()).status,404);
        assert.equal((await get('/admin/login')).status,200);
        continue;
      }
      assert.equal((await get('/')).headers.get('location'),'/setup');
      assert.equal((await get('/admin/login')).headers.get('location'),'/setup');
      assert.equal((await fetch(root+'/setup')).status,403);
      assert.equal((await get('/setup')).status,200);
      assert.equal((await get('/health')).status,200);
      assert.equal((await get('/api/admin/state')).status,503);
      assert.equal((await send({code:'x'})).status,403);
      assert.equal((await send({},{Origin:'https://other.test'})).status,403);
      assert.equal((await send({domain:'other.test'})).status,400);
      assert.equal((await send({password:'short'})).status,400);
      assert.equal((await send()).status,200);
      assert.equal((await send()).status,404);
      assert.equal((await get('/setup')).status,404);
      assert.equal((await get('/admin/login')).status,200);
      const user=await query('SELECT email,password_hash FROM users');
      assert.equal(user.rows.length,1);
      assert.ok(await verifyPassword(body.password,user.rows[0].password_hash));
      await initDatabase();
      assert.deepEqual((await query('SELECT setup_domain,retention_days FROM system_settings')).rows[0],{setup_domain:domain,retention_days:12});
    } finally { server.close();server.closeAllConnections(); }
  }
});

test('official upgrades require matching stable tag, platform, digest, revision and compatible image labels',async()=>{
  const sha='f'.repeat(40);
  const digest='sha256:'+'b'.repeat(64);
  let prerelease=false;
  const request=async url=>({ok:true,json:async()=>url.includes('releases/latest') ? {tag_name:'v1.3.0',prerelease} :
    url.includes('/commits/') ? {sha} : url.includes('/token?') ? {token:'mock'} :
    {manifests:[{platform:{os:'linux',architecture:'arm64'},digest}]}});
  const resolve=target=>stableRelease('1.2.0',target,'linux/arm64',request);
  const result=await resolve('1.3.0');
  assert.equal(result.digest,digest);
  assert.equal(result.revision,sha);
  assert.equal(await resolve('1.3.1'),null);
  assert.equal(await resolve('1.1.0'),null);
  assert.equal(await stableRelease('1.2.0','1.3.0','linux/amd64',request),null);
  prerelease=true;
  assert.equal(await resolve('1.3.0'),null);
  for (const mode of ['linux','1panel','baota']) {
    const commands=[];
    let schema='incompatible';
    const docker=(args,opts)=>{
      commands.push({args,opts});
      if(args[0]==='ps')return 'project_test';
      if(args[0]!=='inspect')return '';
      const template=args[2];
      if(template.includes('Architecture'))return 'linux/arm64';
      if(template.includes('revision'))return sha;
      if(template.includes('update-contract'))return schema;
      if(template.includes('image.version'))return 'v1.3.0';
      return 'sha256:'+'3'.repeat(64);
    };
    const ops=host(docker,mode);
    const next={...result};
    assert.throws(()=>ops.prepare(next),/手动迁移/);
    schema='compose-v1-schema-1';
    ops.prepare(next);ops.switchTo(next);
    const switched=commands.filter(c=>c.args.includes('up'));
    assert.deepEqual(switched.map(c=>c.args.at(-1)),['web','worker']);
    for(const {args,opts} of switched){
      assert.ok(args.includes(mode==='linux'?'compose.production.yaml':'docker-compose.yml'));
      assert.equal(args.includes('project_test'),mode!=='linux');
      assert.equal(opts.env.APP_IMAGE,'ghcr.io/wstimin/youxiang-gl@'+digest);
    }
    assert.ok(deployment(mode).files.includes(mode==='linux'?'Caddyfile':'config/app.env'));
  }
  assert.throws(()=>deployment('unknown'));
});
