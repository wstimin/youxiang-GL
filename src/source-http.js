'use strict';

const dns = require('node:dns').promises;
const https = require('node:https');
const net = require('node:net');
const ipaddr = require('ipaddr.js');

class SourceError extends Error {}
function endpointFor(input) {
  try {
    if(typeof input!=='string') throw new TypeError();
    const url = new URL(input);
    if (url.protocol==='https:' && !url.username && !url.password && !/[?#\\]/.test(input)
        && url.href.length<=2048 && /^[a-z0-9.-]+\.[a-z]+$/i.test(url.hostname)
        && !net.isIP(url.hostname) && !/\.(local|localhost|internal|home|lan)$/i.test(url.hostname)) return url.href;
  } catch {}
  throw new SourceError('请填写公网 HTTPS 接口地址，参数与凭据请在下方单独填写');
}

function publicAddress(value) {
  const ip=ipaddr.parse(value);
  if (ip.range()!=='unicast') return false;
  if (ip.kind()==='ipv4') return !ip.match(ipaddr.parse('192.0.0.0'),24);
  return ip.match(ipaddr.parse('2000::'),3) &&
    !['2001::/23','2001:db8::/32','2002::/16','3fff::/20'].some(cidr=>ip.match(ipaddr.parseCIDR(cidr)));
}

async function requestJson(url,method,headers,body) {
  const signal=AbortSignal.timeout(15000);
  const addresses=await Promise.race([
    dns.lookup(url.hostname,{all:true}),
    new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new SourceError('解析接口地址超时')),{once:true}))
  ]);
  if (!addresses.length || !addresses.every(a=>publicAddress(a.address))) throw new SourceError('仅允许连接公网地址');
  // Pin the vetted address without changing TLS hostname verification or following redirects.
  const {address,family}=addresses[0];
  const res=await new Promise((resolve,reject)=>{
    const req=https.request(url,{
      method,headers,signal,agent:false,family,autoSelectFamily:false,
      lookup:(_host,_options,done)=>done(null,address,family)
    },resolve);
    req.on('error',reject);
    req.end(body);
  });
  if (res.statusCode<200 || res.statusCode>=300) {
    res.destroy();
    throw new SourceError('上游返回 HTTP '+res.statusCode);
  }
  const chunks=[];
  let size=0;
  for await (const chunk of res) {
    size+=chunk.length;
    if(size>8*1024*1024) throw new SourceError('响应超过 8 MB，请减少单次返回数量');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new SourceError('上游未返回有效 JSON'); }
}

module.exports={endpointFor,requestJson,publicAddress,SourceError};
