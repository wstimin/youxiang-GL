'use strict';

const { pool, transaction, audit } = require('./lib');
const { settings } = require('./operations');

function registerReconciliation(app, adminApi) {
  const path = '/api/admin/reconciliation';
  app.get(path, ...adminApi(async (req,res) => {
    const {rows} = await pool.query(`SELECT r.*,m.email FROM mail_reconciliation r JOIN mail_accounts m ON m.id=r.account_id
      WHERE r.admin_id=$1 ORDER BY r.id DESC LIMIT 30`,[req.admin.id]);
    res.json({batches:rows});
  }));
  app.post(path, ...adminApi(async (req,res) => {
    const {accountId,days} = req.body;
    if (!Number.isSafeInteger(Number(accountId)) || Number(accountId)<1) return res.status(400).json({error:'请选择母邮箱'});
    const { retention } = await settings();
    if (!Number.isInteger(days) || days<1 || days>retention) return res.status(400).json({error:'超出保留期'});
    const result = await pool.query(`INSERT INTO mail_reconciliation(account_id,admin_id,days)
      SELECT id,$2,$3 FROM mail_accounts WHERE id=$1 AND enabled AND NOT pending_auth AND provider<>'api'
      ON CONFLICT DO NOTHING RETURNING id`, [accountId,req.admin.id,days]);
    if (!result.rowCount) return res.status(409).json({error:'邮箱不可用或已有核查任务'});
    await audit({actor:'user:'+req.admin.id,action:'reconcile_scan',target:String(result.rows[0].id)});
    res.status(202).json(result.rows[0]);
  }));
  app.post(path+'/:id/:operation', ...adminApi(async (req,res) => {
    const { id,operation } = req.params;
    const result = await transaction(async db => {
      const {rows:[batch]} = await db.query('SELECT * FROM mail_reconciliation WHERE id=$1 AND admin_id=$2 FOR UPDATE',[id,req.admin.id]);
      if (!batch) return;
      if (operation==='apply' && batch.status==='ready') {
        await db.query("UPDATE mail_reconciliation SET status='requested',updated_at=NOW() WHERE id=$1",[id]);
        return {ok:true};
      }
      if (operation==='undo' && ['completed','failed'].includes(batch.status)) {
        // Never overwrite a subsequent manual decision. Keep the message for review.
        const detached = await db.query(`UPDATE mail_messages m SET alias_id=NULL
          FROM reconciliation_items i WHERE i.batch_id=$1 AND i.message_id=m.id AND m.alias_id=i.alias_id
            AND m.mail_account_id=$2 AND NOT m.assignment_locked AND m.mail_expires_at>NOW()
          RETURNING m.id`,[id,batch.account_id]);
        await db.query(`INSERT INTO unmatched_messages(mail_account_id,message_key,sender,subject,mailbox_paths,received_at)
          SELECT mail_account_id,message_id,sender,subject,mailbox_paths,received_at FROM mail_messages
          WHERE id=ANY($1::bigint[]) ON CONFLICT DO NOTHING`,[detached.rows.map(row=>row.id)]);
        await db.query(`UPDATE mail_reconciliation SET status='undone',updated_at=NOW(),
          report=report || jsonb_build_object('detached',$2::int) WHERE id=$1`,[id,detached.rowCount]);
        return {ok:true,detached:detached.rowCount};
      }
    });
    if (!result) return res.status(409).json({error:'批次状态已变更或不属于当前管理员'});
    await audit({actor:'user:'+req.admin.id,action:'reconcile_'+operation,target:id});
    res.json(result);
  }));
}

async function compareFolder(client, account, folder, validity, aliases, processMessage, maxBytes) {
  const batch = account.reconciliation;
  const report = batch.report;
  const since = new Date(new Date(batch.created_at).getTime()-batch.days*86400000);
  const remote = await client.search({since},{uid:true});
  if (!Array.isArray(remote)) throw new Error('邮件夹检索失败');
  const {rows} = await pool.query(`SELECT l.uid FROM mail_message_locations l JOIN mail_messages m ON m.id=l.mail_message_id
    WHERE l.mail_folder_id=$1 AND l.uid_validity=$2 AND m.mail_expires_at>NOW() AND m.received_at>=date_trunc('day',$3::timestamptz)`,[folder.id,validity,since]);
  const known = new Set(rows.map(r => Number(r.uid)));
  const missing = remote.filter(uid=>!known.has(Number(uid)));
  const current = new Set(remote.map(Number));
  const counts = { folder:folder.path, scanned:remote.length, missing:missing.length,
    localOnly:rows.filter(r=>!current.has(Number(r.uid))).length, added:0, duplicates:0, unmatched:0, skipped:0 };
  report.folders.push(counts);
  if (batch.status==='applying') {
    for (let i=0;i<missing.length;i+=50) {
      const uids = missing.slice(i,i+50);
      let remaining = uids.length;
      for await (const msg of client.fetch(uids,{ uid:true,size:true,internalDate:true,source:{start:0,maxLength:maxBytes} },{uid:true})) {
        remaining--;
        if (!msg.internalDate || msg.internalDate < since) { counts.skipped++; continue; }
        const stored = await processMessage(account,folder,msg,aliases,validity);
        if (!stored) counts.skipped++;
        else if (stored.inserted) {
          counts.added++;
          if (!stored.alias_id) counts.unmatched++;
        } else counts.duplicates++;
      }
      counts.skipped += remaining;
    }
  }
}

async function processReconciliation(synchronize) {
  const result = await pool.query(`UPDATE mail_reconciliation SET
    status=CASE status WHEN 'queued' THEN 'scanning' ELSE 'applying' END,updated_at=NOW()
    WHERE id=(SELECT id FROM mail_reconciliation WHERE status IN ('queued','requested')
      ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`);
  const batch = result.rows[0];
  if (!batch) return;
  const account = (await pool.query("SELECT * FROM mail_accounts WHERE id=$1 AND enabled AND NOT pending_auth AND provider<>'api'",[batch.account_id])).rows[0];
  const report = {folders:[]};
  if (batch.status==='applying') report.baseline=batch.report.folders;
  batch.report=report;
  let status;
  try {
    if (!account) throw new Error('邮箱不可用');
    await synchronize({...account,reconciliation:batch});
    status=batch.status==='scanning' ? 'ready' : 'completed';
  } catch {
    status='failed';
    report.error='连接或文件夹处理失败，已停止本批次';
  }
  await pool.query('UPDATE mail_reconciliation SET status=$2,report=$3,updated_at=NOW() WHERE id=$1',[batch.id,status,JSON.stringify(report)]);
  await audit({actor:'worker',action:'reconcile_'+status,target:String(batch.id)});
}

module.exports = { registerReconciliation, processReconciliation, compareFolder };
