'use strict';

const fs = require('node:fs');
const path = require('node:path');
const tar = require('tar-stream');
const { gzipSync } = require('node:zlib');
const { buffer } = require('node:stream/consumers');
const { createHash } = require('node:crypto');
const yaml = require('yaml');
const { version } = require('../package.json');
const image = 'ghcr.io/wstimin/youxiang-gl:v' + version;
const languages = ['en','es-es','ja','ms','pt-br','ru','ko','zh-Hant','zh','tr'];
const localized = (zh,en) => Object.fromEntries(languages.map(lang => [lang, lang.startsWith('zh') ? zh : en]));

function panelCompose(mode) {
  const one = mode === '1panel';
  const {services} = yaml.parse(fs.readFileSync('compose.production.yaml','utf8'));
  delete services.caddy;
  const {web,worker,db,backup} = services;
  const compose = {services,networks:{private:{}}};
  if (one) compose.networks['1panel-network'] = {external:true};
  for (const [key,service] of Object.entries(services)) {
    service.networks = ['private'];
    if (one) {
      service.container_name = '${CONTAINER_NAME}' + (key === 'web' ? '' : '-' + key);
      service.labels = {createdBy:'Apps'};
    }
    if (service === web || service === worker) {
      service.image = one ? '${APP_IMAGE}' : '${APP_IMAGE:-' + image + '}';
      service.env_file = './config/app.env';
      service.environment = {PORT:'3000'};
    } else {
      service.env_file = './config/db.env';
      delete service.environment;
    }
  }
  if (one) web.networks.push('1panel-network');
  web.ports = ['127.0.0.1:' + (one ? '${PANEL_APP_PORT_HTTP}' : '${CODEMAIL_PORT}') + ':3000'];
  db.volumes = ['./data:/var/lib/postgresql/data'];
  db.healthcheck.test = ['CMD-SHELL', 'pg_isready -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"'];
  backup.environment = {PGHOST:'db',BACKUP_DIR:'/backups',BACKUP_INTERVAL_HOURS:'24',BACKUP_RETENTION_DAYS:'14'};
  return compose;
}

function panelFiles(mode) {
  const files = {
    'docker-compose.yml':yaml.stringify(panelCompose(mode), {lineWidth:0}),
    'API.md':fs.readFileSync('docs/API.md'),
    'backup.sh':fs.readFileSync('scripts/backup.sh'),
    'scripts/init.sh':fs.readFileSync('packaging/init.sh'),
    'scripts/uninstall.sh':'#!/bin/sh\nset -eu\nsh scripts/install-maintenance.sh ' + mode + ' uninstall\n'
  };
  for (const file of ['maintenance.cjs','install-maintenance.sh','codemail-maintenance.service','codemail-maintenance.timer']) {
    files['scripts/'+file] = fs.readFileSync('scripts/'+file);
  }
  // Also support staging before the versioned registry image is published.
  for (const file of ['Dockerfile','package.json','package-lock.json']) files['image/'+file] = fs.readFileSync(file);
  for (const dir of ['src','public']) {
    for (const file of fs.readdirSync(dir,{recursive:true}).sort()) {
      const relative = file.split(path.sep).join('/');
      if (!/^[a-zA-Z0-9_/-]+\.(js|sql|html|css|svg)$/.test(relative) || relative.startsWith('vendor/')) continue;
      const source = dir+'/'+relative;
      if (fs.lstatSync(source).isFile()) files['image/'+source] = fs.readFileSync(source);
    }
  }
  files['build-image.sh'] = '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\ndocker build -t ' + image + ' ./image\n';
  if (mode === 'baota') {
    files['install.sh'] = fs.readFileSync('packaging/baota-install.sh');
    files['README.md'] = fs.readFileSync('packaging/baota.md');
    return files;
  }
  const zh = '多邮箱管理、验证码查询与双因素认证';
  const en = 'Mailbox, verification code and two-factor authentication manager';
  const info = {name:'CodeMail',tags:['Tool'],title:zh,description:zh};
  const meta = { ...info, additionalProperties:{
    ...info,key:'codemail',shortDescZh:zh,shortDescEn:en,description:localized(zh,en),
    type:'website',crossVersionUpdate:false,limit:1,architectures:['amd64','arm64'],
    website:'https://github.com/wstimin/youxiang-GL',github:'https://github.com/wstimin/youxiang-GL'
  }};
  const formFields = [
    {default:17890,envKey:'PANEL_APP_PORT_HTTP',label:localized('本机访问端口','Local HTTP port'),required:true,rule:'paramPort',type:'number'},
    {default:image,envKey:'APP_IMAGE',label:localized('应用镜像（保留默认值）','Application image (keep default)'),required:true,type:'text'}
  ];
  files['data.yml'] = yaml.stringify({additionalProperties:{formFields}});
  files['scripts/upgrade.sh'] = '#!/bin/sh\nset -eu\nsh scripts/init.sh 1panel\n';
  const app = {'data.yml':yaml.stringify(meta),'logo.png':fs.readFileSync('packaging/logo.png'),'README.md':fs.readFileSync('packaging/1panel.md')};
  for (const [name,content] of Object.entries(files)) app[version+'/'+name] = content;
  return app;
}

async function build(out) {
  fs.mkdirSync(out,{recursive:true});
  const hashes = [];
  for (const mode of ['1panel','baota']) {
    const name = 'codemail-' + mode + '-v' + version + '.tar.gz';
    const target = path.join(out,name);
    const root = mode === '1panel' ? 'codemail' : 'codemail-baota';
    const archive = tar.pack();
    const packed = buffer(archive);
    const directories = new Set();
    for (const [file,data] of Object.entries(panelFiles(mode))) {
      const name = root+'/'+file;
      const parts = name.split('/');
      for (let i=1; i<parts.length; i++) {
        const dir = parts.slice(0,i).join('/')+'/';
        if (directories.has(dir)) continue;
        archive.entry({name:dir,type:'directory',mode:0o755,mtime:new Date(0)});
        directories.add(dir);
      }
      const content = file.endsWith('.png') ? data : data.toString().replaceAll('\r\n','\n');
      archive.entry({name,mode:file.endsWith('.sh') ? 0o755 : 0o644,mtime:new Date(0)},content);
    }
    archive.finalize();
    const bytes = gzipSync(await packed);
    fs.writeFileSync(target,bytes);
    hashes.push(createHash('sha256').update(bytes).digest('hex')+'  '+name);
    console.log(name);
  }
  fs.writeFileSync(path.join(out,'SHA256SUMS'),hashes.join('\n')+'\n');
}
module.exports = {panelFiles,panelCompose,build};
if (require.main === module) build(path.resolve('dist'));
