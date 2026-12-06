const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/config/database');
const service = require('../src/services/product-deletion.service');

test('category request snapshots archived products and creates a ticket without deleting', async t => {
 const original = db.getConnection, calls = [];
 let committed = false;
 db.getConnection = async () => ({
  beginTransaction: async () => {}, commit: async () => { committed = true; },
  rollback: async () => {}, release: () => {},
  execute: async (sql, values) => {
   calls.push({ sql, values });
   if (sql.startsWith('SELECT id,sku,name,category')) return [[{ id: 8, sku: 'A', name: 'Produit', category: 'Cat' }, { id: 9, sku: 'B', name: 'Archivé', category: 'Cat' }], []];
   if (sql.startsWith('INSERT INTO support_tickets')) return [{ insertId: 12 }, []];
   return [{ affectedRows: 1 }, []];
  }
 });
 t.after(() => { db.getConnection = original; });
 await service.requestDeletion({ tenantId: 42, user: { id: 7 } }, { type: 'category', category: 'Cat', reason: 'Suppression demandée' });
 assert.equal(committed, true);
 assert.doesNotMatch(calls[0].sql, /is_active/);
 assert.deepEqual(calls[0].values, [42, 'Cat']);
 assert.deepEqual(JSON.parse(calls.find(c => c.sql.startsWith('INSERT INTO audit_logs')).values[5]).products.map(p => p.id), [8, 9]);
 assert.equal(calls.some(c => /^DELETE/i.test(c.sql)), false);
});

test('approval is tenant-scoped, removes only selected lines and preserves cash records', async t => {
 const original = db.getConnection, calls = [];
 let committed = false;
 db.getConnection = async () => ({
  beginTransaction: async () => {}, commit: async () => { committed = true; },
  rollback: async () => {}, release: () => {},
  execute: async (sql, values) => {
   calls.push({ sql, values });
   if (sql.startsWith('SELECT id,organization_id,status,assigned_staff_id')) return [[{ id: 12, organization_id: 42, status: 'open', assigned_staff_id: null }], []];
   if (sql.startsWith('SELECT details_json')) return [[{ details_json: JSON.stringify({ type: 'category', products: [{ id: 8, name: 'Produit', sku: 'A' }] }) }], []];
   if (sql.startsWith('SELECT id FROM audit_logs')) return [[], []];
   if (sql.startsWith('SELECT id,sku,name FROM products')) return [[{ id: 8, name: 'Produit', sku: 'A' }], []];
   if (sql.startsWith('SELECT id,status,review_flags')) return [[{ id: 30, status: 'paid', review_flags: null }], []];
   if (sql.startsWith('SELECT id,status FROM purchase_orders')) return [[{ id: 40, status: 'ordered' }], []];
   if (sql.startsWith('SELECT COALESCE(SUM(line_subtotal)')) return [[{ subtotal: 60, tax: 0, total: 60, line_count: 1, remaining: 1, returned: 0 }], []];
   if (sql.startsWith('SELECT COALESCE(SUM(amount),0) paid')) return [[{ paid: 100 }], []];
   if (sql.startsWith('SELECT COALESCE(SUM(refund_amount),0) refunded')) return [[{ refunded: 40 }], []];
   if (sql.startsWith('SELECT COALESCE(SUM(ri.refund_amount)')) return [[{ amount: 0 }], []];
   if (sql.startsWith('SELECT COUNT(*) line_count')) return [[{ line_count: 1, pending: 1, received: 0 }], []];
   return [{ affectedRows: 1 }, []];
  }
 });
 t.after(() => { db.getConnection = original; });
 await service.approveDeletion('12', { scope: 'platform', staffId: 3 });
 assert.equal(committed, true);
 for (const call of calls.filter(c => /^DELETE/i.test(c.sql))) assert.deepEqual(call.values, [42, '8']);
 assert.ok(calls.some(c => c.sql.startsWith('DELETE ri FROM sales_return_items')));
 assert.ok(calls.some(c => c.sql.startsWith('UPDATE sales_invoices SET subtotal')));
 assert.equal(calls.some(c => /^(DELETE|UPDATE).* (sales_payments|cash_movements|sales_returns)\b/i.test(c.sql)), false);
 assert.ok(calls.some(c => c.sql.startsWith('INSERT INTO platform_audit_logs')));
});

test('approval rolls back if selected products no longer exist or the ticket is closed', async t => {
 const original = db.getConnection;
 let rollbacks = 0, closed = false, writes = 0;
 db.getConnection = async () => ({
  beginTransaction: async () => {}, commit: async () => { throw Error('unexpected commit'); },
  rollback: async () => { rollbacks++; }, release: () => {},
  execute: async sql => {
   if (sql.startsWith('SELECT id,organization_id,status,assigned_staff_id')) return [[{ id: 12, organization_id: 42, status: closed ? 'closed' : 'open' }], []];
   if (sql.startsWith('SELECT details_json')) return [[{ details_json: { type: 'product', products: [{ id: 8 }] } }], []];
   if (sql.startsWith('SELECT id FROM audit_logs') || sql.startsWith('SELECT id,sku,name FROM products')) return [[], []];
   writes++; return [{}, []];
  }
 });
 t.after(() => { db.getConnection = original; });
 await assert.rejects(service.approveDeletion(12, { scope: 'tenant', tenantId: 42, userId: 7 }), error => error.status === 409);
 closed = true;
 await assert.rejects(service.approveDeletion(12, { scope: 'tenant', tenantId: 42, userId: 7 }), error => error.status === 409);
 assert.equal(rollbacks, 2);
 assert.equal(writes, 0);
});

test('only the correct audience and organization can approve each request type', async t => {
 const original = db.getConnection;
 let type = 'product', writes = 0;
 db.getConnection = async () => ({
  beginTransaction: async () => {}, commit: async () => { throw Error('unexpected commit'); },
  rollback: async () => {}, release: () => {},
  execute: async sql => {
   if (sql.startsWith('SELECT id,organization_id,status,assigned_staff_id')) return [[{ id: 12, organization_id: 42, status: 'open' }], []];
   if (sql.startsWith('SELECT details_json')) return [[{ details_json: { type, products: [{ id: 8 }] } }], []];
   writes++; return [[], []];
  }
 });
 t.after(() => { db.getConnection = original; });
 await assert.rejects(service.approveDeletion(12, { scope: 'platform', staffId: 3 }), error => error.status === 403);
 await assert.rejects(service.approveDeletion(12, { scope: 'tenant', tenantId: 99, userId: 7 }), error => error.status === 404);
 type = 'category';
 await assert.rejects(service.approveDeletion(12, { scope: 'tenant', tenantId: 42, userId: 7 }), error => error.status === 403);
 assert.equal(writes, 0);
});

test('MySQL keeps mixed invoice payments and refunds while deleting only the snapshot', { skip: process.env.PRODUCT_DELETION_MYSQL_INTEGRATION !== 'true' }, async t => {
 const mysql = require('mysql2/promise');
 const connection = await mysql.createConnection({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: process.env.DB_NAME
 });
 t.after(() => connection.end());
 const tables = [
  'products (id BIGINT PRIMARY KEY, organization_id BIGINT, sku VARCHAR(80), name VARCHAR(190), category VARCHAR(120), is_active BOOLEAN)',
  'users (id BIGINT PRIMARY KEY, organization_id BIGINT, role VARCHAR(30), is_active BOOLEAN)',
  'notifications (organization_id BIGINT, title VARCHAR(180), message TEXT, audience VARCHAR(20), recipient_user_id BIGINT, created_by BIGINT)',
  'support_tickets (id BIGINT AUTO_INCREMENT PRIMARY KEY, organization_id BIGINT, user_id BIGINT, subject VARCHAR(190), message TEXT, status VARCHAR(20), support_token CHAR(32), assigned_staff_id BIGINT, closed_at DATETIME)',
  'audit_logs (id BIGINT AUTO_INCREMENT PRIMARY KEY, organization_id BIGINT, user_id BIGINT, action VARCHAR(100), entity_type VARCHAR(80), entity_id VARCHAR(80), details_json JSON)',
  'platform_audit_logs (staff_id BIGINT, organization_id BIGINT, action VARCHAR(100), entity_type VARCHAR(80), entity_id VARCHAR(80), details_json JSON)',
  'stock_movements (id BIGINT PRIMARY KEY, organization_id BIGINT, product_id BIGINT)',
  'stock_movement_corrections (id BIGINT PRIMARY KEY, organization_id BIGINT, movement_id BIGINT)',
  'sales_invoices (id BIGINT PRIMARY KEY, organization_id BIGINT, status VARCHAR(30), review_flags JSON, subtotal DECIMAL(14,2), tax_amount DECIMAL(14,2), total_amount DECIMAL(14,2))',
  'sales_invoice_items (id BIGINT PRIMARY KEY, invoice_id BIGINT, product_id BIGINT, quantity DECIMAL(14,3), returned_quantity DECIMAL(14,3), line_subtotal DECIMAL(14,2), line_tax DECIMAL(14,2), line_total DECIMAL(14,2))',
  'sales_returns (id BIGINT PRIMARY KEY, invoice_id BIGINT, refund_amount DECIMAL(14,2))',
  'sales_return_items (id BIGINT PRIMARY KEY, return_id BIGINT, invoice_item_id BIGINT, refund_amount DECIMAL(14,2))',
  'sales_payments (id BIGINT PRIMARY KEY, invoice_id BIGINT, amount DECIMAL(14,2))',
  'cash_movements (id BIGINT PRIMARY KEY, invoice_id BIGINT, amount DECIMAL(14,2))',
  'purchase_orders (id BIGINT PRIMARY KEY, organization_id BIGINT, status VARCHAR(30))',
  'purchase_order_items (id BIGINT PRIMARY KEY, purchase_order_id BIGINT, product_id BIGINT, quantity_received DECIMAL(14,3), quantity_ordered DECIMAL(14,3))',
  'support_ticket_messages (organization_id BIGINT, ticket_id BIGINT, user_id BIGINT, staff_id BIGINT, message TEXT)'
 ];
 for (const table of tables) await connection.query(`CREATE TEMPORARY TABLE ${table} ENGINE=InnoDB`);
 const original = db.getConnection;
 db.getConnection = async () => ({
  beginTransaction: () => connection.beginTransaction(), commit: () => connection.commit(),
  rollback: () => connection.rollback(), release: () => {}, execute: (...args) => connection.execute(...args)
 });
 t.after(() => { db.getConnection = original; });
 await connection.query("INSERT INTO products VALUES (1,42,'A','Produit','Cat',1),(2,42,'B','Autre','Autre',1),(3,99,'C','Autre client','Cat',1)");
 await connection.query("INSERT INTO users VALUES (7,42,'CASHIER',1),(8,42,'ADMIN',1),(9,99,'OWNER',1)");
 await connection.query("INSERT INTO stock_movements VALUES (1,42,1),(2,42,2)");
 await connection.query('INSERT INTO stock_movement_corrections VALUES (1,42,1)');
 await connection.query("INSERT INTO sales_invoices VALUES (10,42,'partially_returned',NULL,100,0,100),(11,42,'paid',NULL,25,0,25)");
 await connection.query('INSERT INTO sales_invoice_items VALUES (11,10,1,1,1,40,0,40),(12,10,2,1,0,60,0,60),(13,11,1,1,0,25,0,25)');
 await connection.query('INSERT INTO sales_returns VALUES (20,10,40)');
 await connection.query('INSERT INTO sales_return_items VALUES (21,20,11,40)');
 await connection.query('INSERT INTO sales_payments VALUES (30,10,100),(32,11,25)');
 await connection.query('INSERT INTO cash_movements VALUES (31,10,100),(33,11,25)');
 await connection.query("INSERT INTO purchase_orders VALUES (40,42,'partially_received')");
 await connection.query('INSERT INTO purchase_order_items VALUES (41,40,1,1,1),(42,40,2,0,1)');
 const request = await service.requestDeletion({ tenantId: 42, user: { id: 7 } }, { type: 'category', category: 'Cat', reason: 'Suppression demandée' });
 await connection.query("INSERT INTO products VALUES (4,42,'D','Ajout tardif','Cat',1)");
 await service.approveDeletion(request.id, { scope: 'platform', staffId: 3 });
 const [products] = await connection.query('SELECT id FROM products ORDER BY id');
 assert.deepEqual(products.map(p => p.id), [2, 3, 4]);
 const [[invoice]] = await connection.query('SELECT total_amount,status FROM sales_invoices WHERE id=10');
 assert.equal(invoice.total_amount, '60.00');
 assert.equal(invoice.status, 'paid');
 const [[emptyInvoice]] = await connection.query('SELECT total_amount,status FROM sales_invoices WHERE id=11');
 assert.equal(emptyInvoice.total_amount, '0.00');
 assert.equal(emptyInvoice.status, 'paid');
 const [[amounts]] = await connection.query('SELECT (SELECT SUM(amount) FROM sales_payments) paid,(SELECT SUM(refund_amount) FROM sales_returns) refunded,(SELECT SUM(amount) FROM cash_movements) cash');
 assert.deepEqual([amounts.paid, amounts.refunded, amounts.cash], ['125.00', '40.00', '125.00']);
 const [[remaining]] = await connection.query('SELECT COUNT(*) count FROM sales_return_items');
 assert.equal(remaining.count, 0);
 const [[order]] = await connection.query('SELECT status FROM purchase_orders WHERE id=40');
 assert.equal(order.status, 'ordered');
 const productRequest = await service.requestDeletion({ tenantId: 42, user: { id: 7 } }, { type: 'product', product_id: 4, reason: 'Suppression demandée' });
 const [notifications] = await connection.query('SELECT recipient_user_id FROM notifications');
 assert.deepEqual(notifications.map(n => n.recipient_user_id), [8]);
 await assert.rejects(service.approveDeletion(productRequest.id, { scope: 'platform', staffId: 3 }), error => error.status === 403);
 await service.approveDeletion(productRequest.id, { scope: 'tenant', tenantId: 42, userId: 8 });
 await service.deleteDirectly(42, 8, 2);
 const [lastProducts] = await connection.query('SELECT id FROM products ORDER BY id');
 assert.deepEqual(lastProducts.map(p => p.id), [3]);
 const [[finalInvoice]] = await connection.query('SELECT total_amount,status FROM sales_invoices WHERE id=10');
 assert.equal(finalInvoice.total_amount, '0.00');
 assert.equal(finalInvoice.status, 'paid');
});
