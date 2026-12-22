'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeSecret, parseTotpInput, generateTotp } = require('../src/totp');

test('normalizes a Base32 TOTP secret', () => {
  assert.equal(normalizeSecret('jbsw y3dp-ehpk3pxp==='), 'JBSWY3DPEHPK3PXP');
});

test('parses a standard otpauth TOTP URI', () => {
  assert.deepEqual(
    parseTotpInput('otpauth://totp/GitHub:user%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub'),
    { secret: 'JBSWY3DPEHPK3PXP', issuer: 'GitHub', accountName: 'user@example.com' }
  );
});

test('rejects HOTP and unsupported TOTP parameters', () => {
  assert.throws(() => parseTotpInput('otpauth://hotp/Test?secret=JBSWY3DPEHPK3PXP&counter=1'), /不支持 HOTP/);
  assert.throws(() => parseTotpInput('otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP&digits=8'), /仅支持 SHA1/);
  assert.throws(() => parseTotpInput('otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP&period=60'), /仅支持 SHA1/);
  assert.throws(() => parseTotpInput('A'.repeat(4097)), /过长/);
});

test('generates the RFC 6238 compatible six digit token and timing metadata', () => {
  assert.deepEqual(generateTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59000), {
    code: '287082',
    period: 30,
    remaining: 1,
    generatedAt: '1970-01-01T00:00:59.000Z'
  });
});

test('browser and server agree on TOTP periods, short secrets and RFC 6238 vectors', async () => {
  const { prepareLocalTotp, localTotp } = require('../public/totp-tools');
  for (const secret of ['GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ','JBSWY3DPEHPK3PXP','ABCD2345']) {
    const { key } = await prepareLocalTotp(secret);
    assert.equal(key.extractable, false);
    for (const time of [59000,59999,60000,1111111109000,1234567890000]) {
      const result = await localTotp(key,time);
      assert.equal(result.code,generateTotp(secret,time).code);
      assert.equal(result.expiresAt,Math.floor(time / 30000) * 30000 + 30000);
    }
  }
});

test('public and routine admin responses never expose a stored TOTP secret', () => {
  const server = require('node:fs').readFileSync('src/server.js', 'utf8');
  const publicTotpRoute = server.slice(server.indexOf("app.post('/api/query/totp'"), server.indexOf("app.post('/api/admin/login'"));
  const stateRoute = server.slice(server.indexOf("app.get('/api/admin/state'"), server.indexOf("app.post('/api/admin/mail-account'"));
  assert.match(server, /res\.json\(\{ totps: converted \}\)/);
  assert.doesNotMatch(publicTotpRoute, /secret_encrypted|decrypt\(|secret:\s*(?:saved|parsed|entry)/);
  assert.match(stateRoute, /token_encrypted IS NOT NULL\) AS token_recoverable/);
  assert.match(stateRoute, /SELECT id, secret_hint, issuer, account_name, legacy_alias_address/);
  assert.doesNotMatch(stateRoute, /a\.token_encrypted\s*,|SELECT id, secret_encrypted|decrypt\(|totpEntries:[^\n]*secret/);
});

test('alias and 2FA reveals use the admin session, rate limits and auditing without another password', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('src/server.js', 'utf8');
  const schema = fs.readFileSync('src/schema.sql', 'utf8');
  const admin = fs.readFileSync('public/admin.js', 'utf8');
  const aliasRoute = server.slice(server.indexOf("app.post('/api/admin/aliases/:id/secrets'"), server.indexOf("app.post('/api/admin/totp-entries/:id/secrets'"));
  const totpRoute = server.slice(server.indexOf("app.post('/api/admin/totp-entries/:id/secrets'"), server.indexOf("app.delete('/api/admin/totp-entries/:id'"));
  assert.match(schema, /token_encrypted TEXT/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS totp_entries/);
  const mailboxes = fs.readFileSync('src/mailboxes.js', 'utf8');
  assert.match(mailboxes, /INSERT INTO aliases\(mail_account_id, address, label, token_digest, token_encrypted/);
  assert.match(mailboxes, /\[accountId, address, label, digest\(token\), encrypt\(token\)/);
  assert.match(server, /token_digest = \$1, token_encrypted = \$2/);
  for (const route of [aliasRoute, totpRoute]) {
    assert.match(route, /\.\.\.adminApi\(/);
    assert.match(server, /function adminApi\(handler\)[\s\S]+?noStore\(res\);\s+try \{ await handler/);
    assert.match(route, /rateLimit\(/);
    assert.doesNotMatch(route, /verifyPassword|password_hash|req\.body\.password/);
  }
  assert.match(aliasRoute, /alias_secrets_revealed/);
  assert.match(aliasRoute, /queryToken: decrypt\(alias\.token_encrypted\)/);
  assert.match(totpRoute, /totp_secret_revealed/);
  assert.match(totpRoute, /secret = decrypt\(entry\.secret_encrypted\)/);
  assert.match(admin, /data-alias-secrets/);
  assert.match(admin, /data-totp-secrets/);
  assert.doesNotMatch(admin, /当前管理员密码|alias-secrets-password|totp-secrets-password/);
});

test('standalone TOTP storage is independent from mail aliases', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('src/server.js', 'utf8');
  const schema = fs.readFileSync('src/schema.sql', 'utf8');
  const mailRoute = server.slice(server.indexOf("app.post('/api/query'"), server.indexOf("app.post('/api/query/totp'"));
  const totpRoute = server.slice(server.indexOf("app.post('/api/query/totp'"), server.indexOf("app.post('/api/admin/login'"));
  const table = schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS totp_entries'), schema.indexOf('CREATE TABLE IF NOT EXISTS verification_messages'));
  assert.doesNotMatch(table, /alias_id|REFERENCES aliases/);
  assert.doesNotMatch(mailRoute, /saveStandaloneTotp|totp_entries/);
  assert.doesNotMatch(totpRoute, /verification_messages|code_encrypted/);
  assert.doesNotMatch(totpRoute, /findPublicAlias|req\.body\.token/);
  assert.match(totpRoute, /req\.body\.entries/);
  assert.match(totpRoute, /req\.body\.secret/);
  assert.match(server, /ON CONFLICT \(secret_fingerprint\) DO UPDATE/);
});

test('public page keeps mail and TOTP in separate tabs and forms', () => {
  const fs = require('node:fs');
  const html = fs.readFileSync('public/index.html', 'utf8');
  const script = fs.readFileSync('public/query.js', 'utf8');
  assert.match(html, /data-public-view="mail"/);
  assert.match(html, /data-public-view="totp"/);
  assert.match(html, /button[^>]*data-public-view="batch"/);
  assert.match(html, /button[^>]*data-public-view="totp"/);
  assert.match(html, /id="mail-query-form"/);
  assert.match(html, /id="totp-query-form"/);
  assert.match(html, /id="totp-secret"/);
  assert.match(html, />查询动态码</);
  assert.match(html, />保存 2FA</);
  const queryForm = html.match(/<form id="totp-query-form"[^]*?<\/form>/)[0];
  const saveDialog = html.match(/<dialog id="totp-save-dialog"[^]*?<\/dialog>/)[0];
  assert.match(queryForm, /id="totp-secret"/);
  assert.doesNotMatch(queryForm, /totp-issuer|totp-account-name|服务名称/);
  assert.match(saveDialog, /id="totp-issuer"[^]*id="totp-account-name"[^]*确认保存/);
  assert.equal(html.match(/id="totp-secret"/g).length,1);
  assert.doesNotMatch(html, /提交后密钥会加密保存在服务器|保存并生成动态码/);
  assert.doesNotMatch(html, /转换并保存 2FA/);
  assert.doesNotMatch(script, /已转换并同步到管理后台/);
  assert.match(html, /id="totp-view"/);
  assert.match(html, /styles\.css\?v=120-3/);
  assert.match(html, /vendor\/lucide\.js\?v=20260809-7/);
  assert.match(html, /code-display\.js\?v=124-1/);
  assert.match(html, /query\.js\?v=124-1/);
  assert.match(html, /data-public-view="totp"[\s\S]*?2FA 工具/);
  assert.doesNotMatch(html, /class="twofa-mark"/);
  assert.doesNotMatch(html, /data-lucide="shield-keyhole"/);
  assert.doesNotMatch(html, /id="totp-token"/);
  assert.match(script, /request\('\/api\/query', \{/);
  assert.match(script, /limit: state\.filter === 'code' \? 1 : undefined/);
  assert.match(script, /if \(save\)[^]*?request\('\/api\/query\/totp', \{save:true/);
  assert.doesNotMatch(script.slice(script.indexOf('async function refreshTotps'),script.indexOf('const lastPanelView')), /request\(|fetch\(/);
  assert.match(script, /const activeTotps = new Map\(\)/);
  assert.match(script, /function renderTotpAvatar/);
  assert.match(script, /class="totp-entry"/);
  assert.doesNotMatch(script, /document\.querySelectorAll\('\[data-access-view\]'\)/);
  assert.doesNotMatch(script, /openPublicTool\(view\)/);
  assert.match(script, /code: createMailState\('code'\)/);
  assert.match(script, /all: createMailState\('all'\)/);
});

test('public mail lookup supports bounded batches and automatic refresh', () => {
  const fs = require('node:fs');
  const server = fs.readFileSync('src/server.js', 'utf8');
  const html = fs.readFileSync('public/index.html', 'utf8');
  const script = fs.readFileSync('public/query.js', 'utf8');
  const styles = fs.readFileSync('public/styles.css', 'utf8');
  const batchRoute = server.slice(server.indexOf("app.post('/api/query/batch'"), server.indexOf("app.post('/api/query/batch-inbox'"));

  assert.match(batchRoute, /req\.body\.tokens\.length > 50/);
  assert.match(batchRoute, /req\.body\.tokens\.map\(normalizePublicToken\)/);
  assert.match(batchRoute, /a\.token_digest = ANY\(\$1::text\[\]\)/);
  assert.match(batchRoute, /SELECT a\.id, a\.address, a\.token_digest/);
  assert.match(batchRoute, /LEFT JOIN LATERAL/);
  assert.match(batchRoute, /address: alias\.address/);
  assert.match(batchRoute, /sender: publicSenderName\(alias\.sender\)/);
  assert.match(batchRoute, /status: message \? 'received' : 'waiting'/);
  assert.match(batchRoute, /status: 'invalid'/);
  assert.match(batchRoute, /status: 'invalid_format'/);
  assert.doesNotMatch(batchRoute, /rateLimit\(|failureGuard\(/);
  assert.match(batchRoute, /refreshAfterSeconds: 15/);
  assert.doesNotMatch(batchRoute, /token_encrypted|SELECT[^\n]*address[^\n]*token_encrypted/);
  assert.match(html, /data-public-view="mail"/);
  assert.match(html, /data-public-view="batch"/);
  assert.match(html, /id="mail-batch-tokens"/);
  assert.match(html, /id="mail-batch-result"/);
  assert.match(html, /id="single-code-result"/);
  assert.match(script, /requestBatchTokens\('\/api\/query\/batch', tokens, \{ keyword: activeBatchKeyword \}\)/);
  assert.match(script, /item\.address \|\| `查询项 \$\{item\.index \+ 1\}`/);
  assert.match(script, /splitQueryTokens\(tokens\)/);
  assert.match(script, /setTimeout\(\(\) => refreshMailBatch\(\)/);
  assert.match(script, /let activeMailBatchTokens = \[\]/);
  assert.match(script, /function renderSingleCodeResult\(message, mailbox\)/);
  assert.match(html, /id="mail-batch-toolbar" class="batch-result-toolbar hidden"/);
  assert.match(html, />接收结果<\/span>/);
  assert.doesNotMatch(html, /全部展开/);
  assert.match(script, /mailBatchToolbar\.innerHTML = `[\s\S]*?id="refresh-mail-batch"[\s\S]*?>自动刷新<\/span>/);
  assert.match(script, /mailBatchResultBox\.innerHTML = `<div class="batch-result-scroll"/);
  assert.match(script, /class="batch-summary-stat received"/);
  assert.match(script, /class="batch-summary-stat waiting"/);
  assert.match(script, /class="batch-summary-stat invalid"/);
  assert.match(script, /is-auto-refreshing/);
  assert.match(styles, /\.batch-result-toolbar \{[\s\S]*?display: flex/);
  assert.match(styles, /\.batch-summary-stats \{[\s\S]*?display: flex/);
  assert.match(styles, /\.batch-refresh-button\.is-auto-refreshing \.icon \{[\s\S]*?batch-refresh-spin/);
  assert.match(styles, /\.batch-result-scroll \{[\s\S]*?overflow-y: auto/);
  assert.match(styles, /\.single-code-card \{[\s\S]*?min-height: 220px/);
  assert.doesNotMatch(script, /localStorage|sessionStorage/);
});

test('public QR recognition stays local and only fills the raw TOTP input', () => {
  const fs = require('node:fs');
  const html = fs.readFileSync('public/index.html', 'utf8');
  const script = fs.readFileSync('public/query.js', 'utf8');

  assert.match(html, /id="totp-qr-file"/);
  assert.match(script, /new BarcodeDetector\(\{ formats: \['qr_code'\] \}\)/);
  assert.match(script, /startsWith\('otpauth:\/\/totp\/'\)/);
  assert.match(script, /totpSecretInput\.value = await detectQrCode\(file\)/);
  assert.doesNotMatch(script, /FormData|\/api\/.*qr|fetch\([^\n]*file/);
});
