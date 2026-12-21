'use strict';

const {createHash}=require('node:crypto');
const transport=require('./source-http');
const {SourceError,endpointFor}=transport;
const {normalizeEmail,validEmail}=require('./lib');

const fieldLabels={items:'邮件列表',id:'邮件编号',to:'收件人',from:'发件人',subject:'主题',body:'正文',code:'验证码',date:'收件时间'};
const object=value=>value && typeof value==='object' && !Array.isArray(value);
const unsafe=key=>['__proto__','prototype','constructor'].includes(key);
function parseConfig(input) {
  if(!object(input)) throw new SourceError('请填写接口配置');
  const {method,auth,params,fields}=input;
  if(!['GET','POST'].includes(method) || !['bearer','basic','header','query','json','none'].includes(auth)) {
    throw new SourceError('请选择请求和认证方式');
  }
  if(auth==='json' && method!=='POST') throw new SourceError('JSON 密钥只适用于 POST 请求');
  const authName=['header','query','json'].includes(auth) ? String(input.authName || '').trim() : '';
  if(['header','query','json'].includes(auth) && (!/^[a-z][a-z0-9_-]{0,63}$/i.test(authName) || unsafe(authName))) {
    throw new SourceError('请填写有效的密钥字段名');
  }
  if(auth==='header' && /^(host|content-.*|accept.*|connection|transfer-encoding|upgrade|expect|trailer|te|proxy-.*|forwarded|x-forwarded-.*)$/i.test(authName)) {
    throw new SourceError('该请求头不能用于认证');
  }
  if (!object(params) || Object.keys(params).length>40 || JSON.stringify(params).length>8192) throw new SourceError('请求参数须为 JSON 对象，最多 40 项');
  for (const [key,value] of Object.entries(params)) {
    if(/^(?:password|secret|access[_-]?token|api[_-]?key|authorization|token)$/i.test(key)) throw new SourceError('请将密钥配置在认证区域，不要放入普通参数');
    if (!/^[\w.-]{1,80}$/.test(key) || unsafe(key) || !['string','number','boolean'].includes(typeof value) ||
        (typeof value==='number' && !Number.isFinite(value)) || (['query','json'].includes(auth) && key===authName)) {
      throw new SourceError('参数须为单层键值，不能与认证字段重复');
    }
  }
  const mapping={};
  for(const [key,title] of Object.entries(fieldLabels)) {
    const path=String(fields?.[key] ?? '').trim();
    if(!path && ['id','to','date'].includes(key)) throw new SourceError('请填写'+title+'字段路径');
    if(path && (path.length>200 || !/^[\w\u4e00-\u9fff-]+(?:\.[\w\u4e00-\u9fff-]+){0,11}$/.test(path) || path.split('.').some(unsafe))) {
      throw new SourceError(title+'路径无效，请使用点分隔各层字段');
    }
    mapping[key]=path;
  }
  if(!mapping.subject && !mapping.body && !mapping.code) throw new SourceError('请至少映射主题、正文或验证码中的一项');
  return {method,auth,authName,params,fields:mapping};
}

function readPath(row,path) {
  if (!path) return undefined;
  for (const key of path.split('.')) {
    if (!row || typeof row!=='object' || !Object.hasOwn(row,key)) return undefined;
    row=row[key];
  }
  return row;
}

function mapPage(response,config,after) {
  const {fields}=config;
  const rows=fields.items ? readPath(response,fields.items) : response;
  if (!Array.isArray(rows)) throw new SourceError('找不到邮件数组，请检查列表路径');
  if (rows.length>100) throw new SourceError('一次最多返回 100 封，请调整分页参数');
  const incremental=Object.values(config.params).some(v=>String(v).includes('{after}'));
  const seen=new Set();
  const items=rows.map(row=>{
    function text(key) {
      const value=readPath(row,fields[key]);
      if(value==null) return '';
      if(typeof value!=='string' && !Number.isSafeInteger(value)) throw new SourceError(fieldLabels[key]+'字段需要文本或整数');
      if(String(value).includes('\0')) throw new SourceError('邮件字段包含无效字符');
      return String(value).trim();
    }
    const id=text('id');
    if(!id || id.length>512 || seen.has(id)) throw new SourceError('邮件编号为空、过长或重复');
    seen.add(id);
    if(incremental && (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) throw new SourceError('增量同步需要递增的正整数编号');
    const to=normalizeEmail(text('to'));
    if(!validEmail(to) || to.length>254 || /[,;<>]/.test(to)) throw new SourceError('收件人映射必须指向单个邮箱地址');
    const date=text('date');
    const time=/^\d{10}$/.test(date) ? Number(date)*1000 : /^\d{13}$/.test(date) ? Number(date) : Date.parse(date);
    if (!Number.isFinite(time) || time<=0 || time>Date.now()+60000) throw new SourceError('收件时间无效，请使用 ISO 时间或秒、毫秒时间戳');
    const code=text('code'),subject=text('subject'),body=text('body');
    if(code && !/^[a-z0-9]{4,10}$/i.test(code)) throw new SourceError('验证码字段须为 4 至 10 位数字或字母，可清空映射改用自动提取');
    if(!code && !subject && !body) throw new SourceError('未读到邮件内容，请检查主题、正文或验证码映射');
    const hash=createHash('sha256').update(id).digest('hex');
    return {uid:incremental ? Number(id) : parseInt(hash.slice(0,13),16),receivedAt:new Date(time),
      mapped:{hash,to,from:text('from'),subject,body,code}};
  });
  if(incremental) items.sort((a,b)=>a.uid-b.uid);
  return {items:incremental ? items.filter(i=>i.uid>after) : items,incremental};
}

async function pullCustom(endpoint,config,secret,email,after=0,limit=10) {
  const url=new URL(endpointFor(endpoint));
  const {method,auth,authName}=config;
  const headers={Accept:'application/json','Accept-Encoding':'identity'};
  if(auth!=='none' && (!secret || secret.length>4096 || /[\r\n\0]/.test(secret))) throw new SourceError('请检查 API 凭据');
  if(auth==='basic') {
    if(!secret.includes(':')) throw new SourceError('Basic 凭据格式为 用户名:密码');
    headers.Authorization='Basic '+Buffer.from(secret).toString('base64');
  }
  if(auth==='bearer') headers.Authorization='Bearer '+secret;
  if(auth==='header') headers[authName]=secret;
  if(auth==='query') url.searchParams.set(authName,secret);
  const vars={email,after:Number(after),limit};
  const payload={};
  for(const [name,value] of Object.entries(config.params)) {
    const token=typeof value==='string' && value.match(/^\{(email|after|limit)\}$/);
    const param=token ? vars[token[1]] : typeof value==='string' ? value.replace(/\{(email|after|limit)\}/g,(_,key)=>vars[key]) : value;
    if(method==='GET') url.searchParams.set(name,String(param));
    else payload[name]=param;
  }
  if(auth==='json') payload[authName]=secret;
  if(method==='POST') headers['Content-Type']='application/json';
  const response=await transport.requestJson(url,method,headers,method==='POST'?JSON.stringify(payload):undefined);
  return mapPage(response,config,after);
}

module.exports={parseConfig,pullCustom};
