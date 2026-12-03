const router=require('express').Router();
const db=require('../config/database');
const {audit}=require('../services/audit.service');
const {requireRole}=require('../middleware/auth');
const allowCash=requireRole('OWNER','ADMIN','PHARMACIST','CASHIER');
const {assertCashAccess,requireCashAccess}=require('../middleware/sale-workflow');
const methods=new Set(['cash','mobile_money','bank_transfer','insurance','other']);
const amountIsValid=value=>((typeof value==='number'&&Number.isFinite(value))||(typeof value==='string'&&value.trim()!==''&&Number.isFinite(Number(value))))&&Number(value)>=0&&Number(value)<=999999999999&&Math.abs(Number(value)*100-Math.round(Number(value)*100))<1e-7;
const round=value=>Math.round((Number(value)+Number.EPSILON)*100)/100;
const validId=value=>/^[1-9]\d{0,15}$/.test(String(value))&&Number.isSafeInteger(Number(value));
const correctionAudit=(connection,req,action,id,details)=>connection.execute(
 'INSERT INTO audit_logs(organization_id,user_id,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?,?)',
 [req.tenantId,req.user.id,action,'cash_movement',String(id),JSON.stringify(details)]
);
router.use(allowCash);
router.use(requireCashAccess);

router.get('/',async(req,res,next)=>{
 try{
  const [sessions]=await db.execute(
   `SELECT id,opening_cash,expected_cash,closing_cash,variance,status,opened_at,closed_at
    FROM cash_sessions WHERE organization_id=? ORDER BY id DESC LIMIT 50`,
   [req.tenantId]
  );
  const current=sessions.find(session=>session.status==='open')||null;
  let summary=null;
  if(current){
   const [rows]=await db.execute(
    `SELECT payment_method,
      COALESCE(SUM(CASE WHEN movement_type IN ('sale','income') THEN amount WHEN movement_type IN ('expense','refund') THEN -amount ELSE 0 END),0) net_amount,
      COALESCE(SUM(CASE WHEN movement_type IN ('sale','income') THEN 1 ELSE 0 END),0) inflow_count,
      COALESCE(SUM(CASE WHEN movement_type IN ('expense','refund') THEN 1 ELSE 0 END),0) outflow_count
     FROM cash_movements WHERE session_id=? GROUP BY payment_method`,
    [current.id]
   );
   const cashNet=rows.filter(row=>row.payment_method==='cash').reduce((sum,row)=>sum+Number(row.net_amount),0);
   summary={expected_cash:round(Number(current.opening_cash)+cashNet),by_method:rows};
  }
  const movementSelect=`SELECT m.id,m.session_id,m.movement_type,m.payment_method,m.amount,m.cash_received,m.cash_change,
     m.description,m.invoice_id,m.created_at,u.full_name user_name,
     pc.id pending_id,pc.new_amount pending_amount,pc.reason pending_reason,pc.requested_by pending_by_id,pu.full_name pending_by_name,
     ac.old_amount corrected_from,ac.new_amount corrected_to,ac.reason correction_reason,ac.validated_at corrected_at,ar.full_name correction_by_name,au.full_name validated_by_name
    FROM cash_movements m JOIN users u ON u.id=m.recorded_by
    LEFT JOIN cash_expense_corrections pc ON pc.id=(SELECT MAX(x.id) FROM cash_expense_corrections x WHERE x.movement_id=m.id AND x.status='pending')
    LEFT JOIN users pu ON pu.id=pc.requested_by
    LEFT JOIN cash_expense_corrections ac ON ac.id=(SELECT MAX(x.id) FROM cash_expense_corrections x WHERE x.movement_id=m.id AND x.status='approved')
    LEFT JOIN users ar ON ar.id=ac.requested_by
    LEFT JOIN users au ON au.id=ac.validated_by`;
  const [movements]=await db.execute(`${movementSelect} WHERE m.organization_id=? ORDER BY m.created_at DESC,m.id DESC LIMIT 200`,[req.tenantId]);
  const [pending]=current?await db.execute(`${movementSelect} WHERE m.organization_id=? AND m.session_id=? AND pc.id IS NOT NULL ORDER BY m.id DESC`,[req.tenantId,current.id]):[[]];
  const seen=new Set(movements.map(movement=>String(movement.id)));
  res.json({current_session:current,summary,sessions,movements:[...pending.filter(movement=>!seen.has(String(movement.id))),...movements]});
 }catch(error){next(error);}
});
router.post('/sessions',async(req,res,next)=>{
 const openingCash=req.body?.opening_cash;
 if(!amountIsValid(openingCash))return res.status(400).json({error:'Le fond de caisse initial doit être un montant positif ou nul.'});
 let connection;
 try{
  connection=await db.getConnection();await connection.beginTransaction();
  await assertCashAccess(req,connection,{lock:true});
  const [open]=await connection.execute("SELECT id FROM cash_sessions WHERE organization_id=? AND status='open' LIMIT 1 FOR UPDATE",[req.tenantId]);
  if(open.length)throw Object.assign(Error('Une session de caisse est déjà ouverte.'),{status:409});
  const [created]=await connection.execute(
   'INSERT INTO cash_sessions(organization_id,opened_by,opening_cash) VALUES(?,?,?)',
   [req.tenantId,req.user.id,round(openingCash)]
  );
  await connection.commit();connection.release();connection=null;
  await audit({tenantId:req.tenantId,userId:req.user.id,action:'CASH_SESSION_OPENED',entityType:'cash_session',entityId:created.insertId,details:{openingCash:round(openingCash)}});
  res.status(201).json({id:created.insertId,message:'Session de caisse ouverte.'});
 }catch(error){if(connection){await connection.rollback();connection.release();}if(error.status)return res.status(error.status).json({error:error.message});next(error);}
});
router.post('/sessions/:id/close',async(req,res,next)=>{
 const closingCash=req.body?.closing_cash;
 if(!amountIsValid(closingCash))return res.status(400).json({error:'Le montant compté doit être un montant positif ou nul.'});
 let connection;
 try{
  connection=await db.getConnection();await connection.beginTransaction();
  await assertCashAccess(req,connection,{lock:true});
  const [sessions]=await connection.execute(
   "SELECT id,opening_cash FROM cash_sessions WHERE id=? AND organization_id=? AND status='open' FOR UPDATE",
   [req.params.id,req.tenantId]
  );
  if(!sessions.length)throw Object.assign(Error('Session ouverte introuvable.'),{status:404});
  const [pending]=await connection.execute(
   `SELECT c.id FROM cash_expense_corrections c JOIN cash_movements m ON m.id=c.movement_id
    WHERE c.organization_id=? AND m.session_id=? AND c.status='pending' LIMIT 1`,
   [req.tenantId,req.params.id]
  );
  if(pending.length)throw Object.assign(Error('Traitez les corrections de dépenses en attente avant de clôturer la caisse.'),{status:409});
  const [[movements]]=await connection.execute(
   `SELECT COALESCE(SUM(CASE WHEN movement_type IN ('sale','income') THEN amount WHEN movement_type IN ('expense','refund') THEN -amount ELSE 0 END),0) net_cash
    FROM cash_movements WHERE session_id=? AND payment_method='cash'`,
   [req.params.id]
  );
  const expected=round(Number(sessions[0].opening_cash)+Number(movements.net_cash)),actual=round(closingCash),variance=round(actual-expected);
  await connection.execute(
   "UPDATE cash_sessions SET expected_cash=?,closing_cash=?,variance=?,status='closed',closed_by=?,closed_at=CURRENT_TIMESTAMP WHERE id=? AND organization_id=? AND status='open'",
   [expected,actual,variance,req.user.id,req.params.id,req.tenantId]
  );
  await connection.commit();connection.release();connection=null;
  await audit({tenantId:req.tenantId,userId:req.user.id,action:'CASH_SESSION_CLOSED',entityType:'cash_session',entityId:req.params.id,details:{expectedCash:expected,closingCash:actual,variance}});
  res.json({message:'Session clôturée.',expected_cash:expected,closing_cash:actual,variance});
 }catch(error){if(connection){await connection.rollback();connection.release();}if(error.status)return res.status(error.status).json({error:error.message});next(error);}
});
router.post('/movements/:id/corrections',async(req,res,next)=>{
 const amount=req.body?.amount,reason=typeof req.body?.reason==='string'?req.body.reason.trim():'';
 if(!validId(req.params.id)||!amountIsValid(amount)||Number(amount)<=0||reason.length<3||reason.length>500)return res.status(400).json({error:'Montant positif et motif de 3 à 500 caractères requis.'});
 let connection;
 try{
  connection=await db.getConnection();await connection.beginTransaction();
  await assertCashAccess(req,connection,{lock:true});
  const [rows]=await connection.execute(
   `SELECT m.id,m.amount,m.session_id,s.status FROM cash_movements m JOIN cash_sessions s ON s.id=m.session_id AND s.organization_id=m.organization_id
    WHERE m.id=? AND m.organization_id=? AND m.movement_type='expense' FOR UPDATE`,[req.params.id,req.tenantId]
  );
  if(!rows.length)throw Object.assign(Error('Dépense introuvable.'),{status:404});
  if(rows[0].status!=='open')throw Object.assign(Error('La session de cette dépense est clôturée.'),{status:409});
  if(Number(rows[0].amount)===Number(amount))throw Object.assign(Error('Le nouveau montant est identique au montant actuel.'),{status:400});
  const [pending]=await connection.execute("SELECT id FROM cash_expense_corrections WHERE movement_id=? AND status='pending' LIMIT 1",[rows[0].id]);
  if(pending.length)throw Object.assign(Error('Une correction est déjà en attente pour cette dépense.'),{status:409});
  const [created]=await connection.execute(
   'INSERT INTO cash_expense_corrections(organization_id,movement_id,requested_by,old_amount,new_amount,reason) VALUES(?,?,?,?,?,?)',
   [req.tenantId,rows[0].id,req.user.id,rows[0].amount,round(amount),reason]
  );
  await correctionAudit(connection,req,'CASH_EXPENSE_CORRECTION_REQUESTED',rows[0].id,{correctionId:created.insertId,oldAmount:rows[0].amount,newAmount:round(amount),reason});
  await connection.commit();connection.release();connection=null;
  res.status(201).json({id:created.insertId,message:'Correction soumise à un autre administrateur pour validation.'});
 }catch(error){if(connection){await connection.rollback();connection.release();}if(error.status)return res.status(error.status).json({error:error.message});next(error);}
});
router.post('/corrections/:id/:decision',requireRole('OWNER','ADMIN'),async(req,res,next)=>{
 const decision=req.params.decision,note=req.body?.note;
 if(!validId(req.params.id)||!['approve','reject'].includes(decision)||(note!==undefined&&(typeof note!=='string'||note.length>500)))return res.status(400).json({error:'Décision ou note invalide.'});
 let connection;
 try{
  connection=await db.getConnection();await connection.beginTransaction();
  await assertCashAccess(req,connection,{lock:true});
  const [rows]=await connection.execute(
   `SELECT c.id,c.movement_id,c.requested_by,c.old_amount,c.new_amount,c.status,m.amount,m.payment_method,s.status session_status
    FROM cash_expense_corrections c JOIN cash_movements m ON m.id=c.movement_id AND m.organization_id=c.organization_id
    JOIN cash_sessions s ON s.id=m.session_id AND s.organization_id=m.organization_id
    WHERE c.id=? AND c.organization_id=? FOR UPDATE`,[req.params.id,req.tenantId]
  );
  if(!rows.length)throw Object.assign(Error('Correction introuvable.'),{status:404});
  const correction=rows[0];
  if(correction.status!=='pending')throw Object.assign(Error('Cette correction a déjà été traitée.'),{status:409});
  if(String(correction.requested_by)===String(req.user.id))throw Object.assign(Error('La décision doit être prise par un autre utilisateur.'),{status:403});
  if(correction.session_status!=='open')throw Object.assign(Error('La session de cette dépense est clôturée.'),{status:409});
  if(decision==='approve'&&Number(correction.amount)!==Number(correction.old_amount))throw Object.assign(Error('Le montant de la dépense a changé ; rejetez la demande puis créez une nouvelle correction.'),{status:409});
  if(decision==='approve')await connection.execute('UPDATE cash_movements SET amount=?,cash_received=? WHERE id=? AND organization_id=?',
   [correction.new_amount,correction.payment_method==='cash'?correction.new_amount:0,correction.movement_id,req.tenantId]);
  await connection.execute('UPDATE cash_expense_corrections SET status=?,validated_by=?,validated_at=NOW(),decision_note=? WHERE id=? AND organization_id=?',
   [decision==='approve'?'approved':'rejected',req.user.id,note?.trim()||null,correction.id,req.tenantId]);
  await correctionAudit(connection,req,decision==='approve'?'CASH_EXPENSE_CORRECTION_APPROVED':'CASH_EXPENSE_CORRECTION_REJECTED',correction.movement_id,{correctionId:correction.id,oldAmount:correction.old_amount,newAmount:correction.new_amount,note:note?.trim()||null});
  await connection.commit();connection.release();connection=null;
  res.json({message:decision==='approve'?'Correction validée et appliquée.':'Correction rejetée.'});
 }catch(error){if(connection){await connection.rollback();connection.release();}if(error.status)return res.status(error.status).json({error:error.message});next(error);}
});
router.post('/movements',async(req,res,next)=>{
 const body=req.body||{},type=body.movement_type,method=body.payment_method,amount=body.amount,description=typeof body.description==='string'?body.description.trim():'';
 if(!['income','expense'].includes(type)||!methods.has(method)||!amountIsValid(amount)||Number(amount)<=0||description.length<3||description.length>255)return res.status(400).json({error:'Type, mode, montant et motif valide requis.'});
 let connection;
 try{
  connection=await db.getConnection();await connection.beginTransaction();
  await assertCashAccess(req,connection,{lock:true});
  const [sessions]=await connection.execute("SELECT id FROM cash_sessions WHERE organization_id=? AND status='open' ORDER BY id DESC LIMIT 1 FOR UPDATE",[req.tenantId]);
  if(!sessions.length)throw Object.assign(Error('Ouvrez une session de caisse avant d’enregistrer un mouvement.'),{status:409});
  const [created]=await connection.execute(
   `INSERT INTO cash_movements(organization_id,session_id,movement_type,payment_method,amount,cash_received,description,recorded_by)
    VALUES(?,?,?,?,?,?,?,?)`,
   [req.tenantId,sessions[0].id,type,method,round(amount),method==='cash'?round(amount):0,description,req.user.id]
  );
  await connection.commit();connection.release();connection=null;
  await audit({tenantId:req.tenantId,userId:req.user.id,action:type==='income'?'CASH_INCOME_RECORDED':'CASH_EXPENSE_RECORDED',entityType:'cash_movement',entityId:created.insertId,details:{method,amount:round(amount),description}});
  res.status(201).json({id:created.insertId,message:type==='income'?'Recette enregistrée.':'Dépense enregistrée.'});
 }catch(error){if(connection){await connection.rollback();connection.release();}if(error.status)return res.status(error.status).json({error:error.message});next(error);}
});
module.exports=router;
