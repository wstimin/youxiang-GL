'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const script = fs.readFileSync('public/query.js','utf8');
const helpers = script.slice(script.indexOf('function splitQueryTokens('), script.indexOf('function mailBatchStatus('));

for (const mode of ['batch','batch-inbox']) {
  test(mode+' isolates failed groups, preserves input order and retries only transient errors', async () => {
    const tokens = Array.from({length:120}, (_,i) => i);
    for (const failure of ['temporary','persistent','incomplete','invalid']) {
      const attempts = [0,0,0];
      let running = 0, peak = 0;
      const request = async (url,body) => {
        assert.equal(url,'/api/query/'+mode);
        assert.equal(body.keyword,'sample');
        const part = Math.floor(body.tokens[0]/50);
        attempts[part]++;
        peak = Math.max(peak,++running);
        await new Promise(resolve => setImmediate(resolve));
        running--;
        if (part === 1) {
          if (failure === 'incomplete') return {results:[]};
          if (failure !== 'temporary' || attempts[part] === 1) {
            throw Object.assign(new Error('unavailable'),{status:failure==='invalid' ? 400 : 503});
          }
        }
        return {results:body.tokens.map((token,index) => ({index,token,status:'ready'}))};
      };
      const load = vm.runInNewContext(helpers+'\nrequestBatchTokens',{request,setTimeout:setImmediate});
      const {results,failed} = await load('/api/query/'+mode,tokens,{keyword:'sample'});
      assert.equal(peak,2);
      assert.deepEqual(attempts,[1,failure==='invalid' ? 1 : 2,1]);
      assert.equal(failed,failure==='temporary' ? 0 : 50);
      assert.equal(results.length,120);
      results.forEach((item,i) => {
        assert.equal(item.index,i);
        if (failed && i>=50 && i<100) assert.equal(item.status,'unavailable');
        else assert.equal(item.token,i);
      });
    }
  });
}
