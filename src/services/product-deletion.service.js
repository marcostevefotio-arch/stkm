const db = require('../config/database');

const requestAction = 'PRODUCT_DELETION_REQUESTED';
const decisionAction = 'PRODUCT_DELETION_APPROVED';
const failure = (message, status) => Object.assign(Error(message), { status });
const parseDetails = value => typeof value === 'string' ? JSON.parse(value) : value;

async function requestDeletion(req, body) {
 const type = body?.type;
 if (!['product', 'category'].includes(type)) throw failure('Sélectionnez un produit ou une catégorie.', 400);
 if (type === 'product' && !/^[1-9]\d{0,14}$/.test(String(body.product_id || ''))) throw failure('Produit invalide.', 400);
 if (type === 'category' && (typeof body.category !== 'string' || !body.category.trim() || body.category.length > 120)) throw failure('Catégorie invalide.', 400);
 const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
 if (reason.length < 10 || reason.length > 1000) throw failure('Indiquez un motif de 10 à 1 000 caractères.', 400);
 const connection = await db.getConnection();
 try {
  await connection.beginTransaction();
  const [products] = await connection.execute(
   `SELECT id,sku,name,category FROM products WHERE organization_id=? AND ${type === 'product' ? 'id=?' : 'category=?'} ORDER BY id FOR UPDATE`,
   [req.tenantId, type === 'product' ? body.product_id : body.category.trim()]
  );
  if (!products.length) throw failure('Aucun produit trouvé.', 404);
  const title = type === 'product' ? `produit ${products[0].name} (${products[0].sku})` : `catégorie ${body.category.trim()}`;
  const subject = `Suppression définitive : ${title}`.slice(0, 190);
  const message = `Demande de suppression définitive : ${title}.\n${products.length} produit(s), y compris les produits archivés, sélectionnés à la demande.\nMotif : ${reason}\n${type === 'product' ? 'Validation par le propriétaire ou un administrateur de l’établissement.' : 'Validation par le support technique.'}\nLes lignes et mouvements liés seront supprimés ; paiements et remboursements réels seront conservés.`;
  const [result] = await connection.execute('INSERT INTO support_tickets(organization_id,user_id,subject,message,status) VALUES(?,?,?,?,?)', [req.tenantId, req.user.id, subject, message, 'open']);
  await connection.execute('INSERT INTO audit_logs(organization_id,user_id,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?,?)',
   [req.tenantId, req.user.id, requestAction, 'support_ticket', String(result.insertId), JSON.stringify({ type, products })]);
  if (type === 'product') await connection.execute(
   `INSERT INTO notifications(organization_id,title,message,audience,recipient_user_id,created_by)
    SELECT ?,?,?, 'user',id,? FROM users WHERE organization_id=? AND role IN ('OWNER','ADMIN') AND is_active=TRUE`,
   [req.tenantId, 'Demande de suppression de produit', `Une demande attend votre décision dans Assistance > Mes demandes : ${title}.`, req.user.id, req.tenantId]);
  await connection.commit();
  return { id: result.insertId, message: type === 'product' ? 'Demande envoyée au propriétaire et aux administrateurs. Aucune donnée n’a encore été supprimée.' : 'Demande de suppression envoyée au support. Aucune donnée n’a encore été supprimée.' };
 } catch (error) {
  await connection.rollback();
  throw error;
 } finally { connection.release(); }
}

async function getRequest(connection, ticketId, tenantId) {
 const [rows] = await connection.execute(
  'SELECT details_json FROM audit_logs WHERE organization_id=? AND entity_type=? AND entity_id=? AND action=? ORDER BY id LIMIT 1',
  [tenantId, 'support_ticket', String(ticketId), requestAction]
 );
 return rows.length ? parseDetails(rows[0].details_json) : null;
}

async function deleteProducts(connection, tenantId, request) {
  const ids = request.products.map(p => String(p.id)), marks = ids.map(() => '?').join(',');
  const values = [tenantId, ...ids];
  const [products] = await connection.execute(`SELECT id,sku,name FROM products WHERE organization_id=? AND id IN (${marks}) ORDER BY id FOR UPDATE`, values);
  if (products.length !== ids.length) throw failure('La sélection a changé : au moins un produit a déjà été supprimé. Créez une nouvelle demande.', 409);
  const [invoices] = await connection.execute(
   `SELECT id,status,review_flags FROM sales_invoices i WHERE organization_id=? AND EXISTS (SELECT 1 FROM sales_invoice_items si WHERE si.invoice_id=i.id AND si.product_id IN (${marks})) FOR UPDATE`, values);
  const [orders] = await connection.execute(
   `SELECT id,status FROM purchase_orders o WHERE organization_id=? AND EXISTS (SELECT 1 FROM purchase_order_items pi WHERE pi.purchase_order_id=o.id AND pi.product_id IN (${marks})) FOR UPDATE`, values);
  await connection.execute(`DELETE c FROM stock_movement_corrections c JOIN stock_movements m ON m.id=c.movement_id AND m.organization_id=c.organization_id WHERE m.organization_id=? AND m.product_id IN (${marks})`, values);
  await connection.execute(`DELETE FROM stock_movements WHERE organization_id=? AND product_id IN (${marks})`, values);
  await connection.execute(`DELETE ri FROM sales_return_items ri JOIN sales_invoice_items si ON si.id=ri.invoice_item_id JOIN sales_invoices i ON i.id=si.invoice_id WHERE i.organization_id=? AND si.product_id IN (${marks})`, values);
  await connection.execute(`DELETE si FROM sales_invoice_items si JOIN sales_invoices i ON i.id=si.invoice_id WHERE i.organization_id=? AND si.product_id IN (${marks})`, values);
  await connection.execute(`DELETE pi FROM purchase_order_items pi JOIN purchase_orders o ON o.id=pi.purchase_order_id WHERE o.organization_id=? AND pi.product_id IN (${marks})`, values);
  for (const invoice of invoices) {
   const flags = invoice.review_flags ? parseDetails(invoice.review_flags) : null;
   const remainingFlags = Array.isArray(flags) ? flags.filter(flag => !ids.includes(String(flag.product_id))) : flags;
   const [[lines]] = await connection.execute(
    `SELECT COALESCE(SUM(line_subtotal),0) subtotal,COALESCE(SUM(line_tax),0) tax,
     COALESCE(SUM(line_total),0) total,COUNT(*) line_count,
     COALESCE(SUM(returned_quantity<quantity),0) remaining,COALESCE(SUM(returned_quantity>0),0) returned
     FROM sales_invoice_items WHERE invoice_id=?`, [invoice.id]);
   const [[payments]] = await connection.execute('SELECT COALESCE(SUM(amount),0) paid FROM sales_payments WHERE invoice_id=?', [invoice.id]);
   const [[refunds]] = await connection.execute('SELECT COALESCE(SUM(refund_amount),0) refunded FROM sales_returns WHERE invoice_id=?', [invoice.id]);
   const [[returned]] = await connection.execute('SELECT COALESCE(SUM(ri.refund_amount),0) amount FROM sales_return_items ri JOIN sales_returns r ON r.id=ri.return_id WHERE r.invoice_id=?', [invoice.id]);
   const netPaid = Number(payments.paid) - Number(refunds.refunded);
   let status = invoice.status;
   if (status !== 'cancelled') {
    if (!Number(lines.line_count)) status = 'paid';
    else if (!Number(lines.remaining)) status = 'returned';
    else if (Number(lines.returned)) status = 'partially_returned';
    else if (netPaid + 0.001 >= Number(lines.total) - Number(returned.amount)) status = 'paid';
    else if (netPaid > 0) status = 'partially_paid';
    else status = 'issued';
   }
   await connection.execute('UPDATE sales_invoices SET subtotal=?,tax_amount=?,total_amount=?,review_flags=?,status=? WHERE id=? AND organization_id=?',
    [lines.subtotal, lines.tax, lines.total, remainingFlags?.length ? JSON.stringify(remainingFlags) : null, status, invoice.id, tenantId]);
  }
  for (const order of orders) if (!['draft', 'cancelled'].includes(order.status)) {
   const [[lines]] = await connection.execute(
    'SELECT COUNT(*) line_count,COALESCE(SUM(quantity_received<quantity_ordered),0) pending,COALESCE(SUM(quantity_received>0),0) received FROM purchase_order_items WHERE purchase_order_id=?', [order.id]);
   const status = !Number(lines.line_count) ? 'cancelled' : !Number(lines.pending) ? 'received' : Number(lines.received) ? 'partially_received' : 'ordered';
   await connection.execute('UPDATE purchase_orders SET status=? WHERE id=? AND organization_id=?', [status, order.id, tenantId]);
  }
  await connection.execute(`DELETE FROM products WHERE organization_id=? AND id IN (${marks})`, values);
  return { products: request.products, invoiceIds: invoices.map(i => i.id), orderIds: orders.map(o => o.id) };
}

async function deleteDirectly(tenantId, userId, productId) {
 const connection = await db.getConnection();
 try {
  await connection.beginTransaction();
  const [products] = await connection.execute('SELECT id,sku,name,category FROM products WHERE organization_id=? AND id=? FOR UPDATE', [tenantId, productId]);
  if (!products.length) throw failure('Produit introuvable.', 404);
  const details = await deleteProducts(connection, tenantId, { products });
  await connection.execute('INSERT INTO audit_logs(organization_id,user_id,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?,?)',
   [tenantId, userId, 'PRODUCT_DELETED', 'product', String(productId), JSON.stringify(details)]);
  await connection.commit();
  return { message: 'Produit supprimé définitivement. Vérifiez les factures et les trop-perçus éventuels.' };
 } catch (error) {
  await connection.rollback();
  throw error;
 } finally { connection.release(); }
}

async function approveDeletion(ticketId, actor) {
 const connection = await db.getConnection();
 try {
  await connection.beginTransaction();
  const [tickets] = await connection.execute('SELECT id,organization_id,status,assigned_staff_id,user_id FROM support_tickets WHERE id=? AND support_token IS NULL FOR UPDATE', [ticketId]);
  if (!tickets.length || (actor.scope === 'tenant' && String(tickets[0].organization_id) !== String(actor.tenantId))) throw failure('Demande introuvable.', 404);
  const ticket = tickets[0];
  if (ticket.status === 'closed') throw failure('Cette demande est clôturée.', 409);
  if (actor.staffId && ticket.assigned_staff_id && String(ticket.assigned_staff_id) !== String(actor.staffId) && !actor.admin) throw failure('Cette demande est prise en charge par un autre employé.', 403);
  const request = await getRequest(connection, ticket.id, ticket.organization_id);
  if (!request || !['product', 'category'].includes(request.type) || !Array.isArray(request.products) || !request.products.length || request.products.some(p => !/^[1-9]\d{0,14}$/.test(String(p.id))) || (request.type === 'product' && request.products.length !== 1)) throw failure('Demande de suppression introuvable ou invalide.', 409);
  if ((request.type === 'product' && actor.scope !== 'tenant') || (request.type === 'category' && actor.scope !== 'platform')) throw failure('Cette demande doit être validée par les personnes autorisées.', 403);
  const [previous] = await connection.execute('SELECT id FROM audit_logs WHERE organization_id=? AND entity_type=? AND entity_id=? AND action=? LIMIT 1', [ticket.organization_id, 'support_ticket', String(ticket.id), decisionAction]);
  if (previous.length) throw failure('Cette demande a déjà été exécutée.', 409);
  const details = JSON.stringify({ ...await deleteProducts(connection, ticket.organization_id, request), staffId: actor.staffId || null });
  await connection.execute('INSERT INTO audit_logs(organization_id,user_id,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?,?)',
   [ticket.organization_id, actor.userId || null, decisionAction, 'support_ticket', String(ticket.id), details]);
  if (actor.staffId) await connection.execute('INSERT INTO platform_audit_logs(staff_id,organization_id,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?,?)',
   [actor.staffId, ticket.organization_id, decisionAction, 'support_ticket', String(ticket.id), details]);
  await connection.execute('INSERT INTO support_ticket_messages(organization_id,ticket_id,user_id,staff_id,message) VALUES(?,?,?,?,?)',
   [ticket.organization_id, ticket.id, actor.userId || null, actor.staffId || null, 'Suppression définitive exécutée. Les paiements et remboursements réels ont été conservés ; vérifiez les éventuels trop-perçus et écarts de retour sur les factures concernées.']);
  if (actor.scope === 'tenant') await connection.execute(
   "INSERT INTO notifications(organization_id,title,message,audience,recipient_user_id,created_by) VALUES(?,?,?,'user',?,?)",
   [ticket.organization_id, 'Suppression de produit validée', 'Votre demande a été validée et le produit supprimé. Consultez Assistance > Mes demandes.', ticket.user_id, actor.userId]);
  await connection.execute("UPDATE support_tickets SET status='closed',closed_at=NOW() WHERE id=?", [ticket.id]);
  await connection.commit();
  return { message: 'Suppression exécutée. Vérifiez les factures et les trop-perçus éventuels.' };
 } catch (error) {
  await connection.rollback();
  throw error;
 } finally { connection.release(); }
}

module.exports = { requestDeletion, getRequest, approveDeletion, deleteDirectly };
