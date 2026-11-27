require('dotenv').config(); const express = require('express'), helmet = require('helmet'), compression = require('compression'), cors = require('cors'), rateLimit = require('./middleware/rate-limit'), path = require('path');
const { authenticate } = require('./middleware/auth'), tenant = require('./middleware/tenant'), { requireFeature } = require('./middleware/plan-access'); const app = express();
app.use(require('./services/http-monitor.service').middleware);
app.use(require('./config/database').sqlMonitor.middleware);
app.use(
    helmet({
        hsts: false,
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'"],
                styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
                fontSrc: ["'self'", 'https://fonts.gstatic.com'],
                imgSrc: ["'self'", 'data:', 'https:', 'blob:'],
                connectSrc: ["'self'"],
                upgradeInsecureRequests: null
            }
        }
    })
);
app.use(compression()); app.use(cors({ origin: process.env.APP_URL || false })); app.use('/api/settings', authenticate, tenant, express.json({ limit: '25mb' }), require('./routes/settings.routes')); app.use(express.json({ limit: '3mb' })); app.use(express.urlencoded({ extended: false })); app.use(require('./middleware/traffic').trafficMeter);
app.use('/api/auth/login', rateLimit({ windowMs: 900000, limit: 20 })); app.use('/api/auth', require('./routes/auth.routes'));
app.use('/api/public/register', rateLimit({ windowMs: 3600000, limit: 10, standardHeaders: true, legacyHeaders: false }));
app.use('/api/public', require('./routes/public.routes'));
app.use('/api/dashboard', authenticate, tenant, require('./routes/dashboard.routes')); app.use('/api/products', authenticate, tenant, requireFeature('stock'), require('./routes/products.routes')); app.use('/api/stock', authenticate, tenant, requireFeature('stock'), require('./routes/stock.routes')); app.use('/api/suppliers', authenticate, tenant, requireFeature('procurement'), require('./routes/suppliers.routes')); app.use('/api/purchases', authenticate, tenant, requireFeature('procurement'), require('./routes/purchases.routes')); app.use('/api/patients', authenticate, tenant, requireFeature('patients'), require('./routes/patients.routes')); app.use('/api/insurers', authenticate, tenant, requireFeature('patients'), require('./routes/insurers.routes')); app.use('/api/search', authenticate, tenant, require('./routes/search.routes')); app.use('/api/notifications', authenticate, tenant, require('./routes/notifications.routes'));
app.use('/api/support', authenticate, tenant, require('./routes/support.routes'));
app.use('/api/sales', authenticate, tenant, requireFeature('sales'), require('./routes/sales.routes')); app.use('/api/cash', authenticate, tenant, requireFeature('cash'), require('./routes/cash.routes'));
app.use('/api/reports', authenticate, tenant, requireFeature('reports'), require('./routes/reports.routes'));
app.use('/api/accounting', authenticate, tenant, requireFeature('reports'), require('./routes/accounting.routes'));
app.use('/api/admin', authenticate, tenant, require('./routes/admin.routes'));
app.get('/api/subscription/invoices', authenticate, tenant, async (req, res, next) => { try { if (!['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Permission insuffisante.' }); const db = require('./config/database'); const [x] = await db.execute("SELECT i.id,i.invoice_number,DATE_FORMAT(i.period_start,'%Y-%m-%d') period_start,DATE_FORMAT(i.period_end,'%Y-%m-%d') period_end,i.subtotal,i.discount_amount,i.total_amount,i.currency,i.status,DATE_FORMAT(i.due_date,'%Y-%m-%d') due_date,i.paid_at,EXISTS(SELECT 1 FROM subscription_payments sp WHERE sp.subscription_id=i.subscription_id AND sp.provider_reference=i.invoice_number AND sp.payment_status='paid') has_receipt FROM platform_invoices i WHERE i.organization_id=? ORDER BY i.created_at DESC,i.id DESC LIMIT 50", [req.tenantId]); res.json(x); } catch (e) { next(e); } });
app.get('/api/subscription/invoices/:id/receipt', authenticate, tenant, async (req, res, next) => {
    if (!['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Permission insuffisante.' });
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(400).json({ error: 'Facture invalide.' });
    try {
        const receipt = await require('./services/subscription-receipt.service').getSubscriptionReceipt(require('./config/database'), req.params.id, req.tenantId);
        if (!receipt) return res.status(404).json({ error: 'Reçu de paiement enregistré introuvable.' });
        res.json(receipt);
    } catch (error) { next(error); }
});
app.use('/api/alerts', authenticate, tenant, require('./routes/alerts.routes'));
app.get('/api/subscription', authenticate, tenant, async (req, res, next) => { try { const db = require('./config/database'); const [x] = await db.execute("SELECT s.status,s.billing_interval,DATE_FORMAT(s.current_period_start,'%Y-%m-%d') current_period_start,DATE_FORMAT(s.current_period_end,'%Y-%m-%d') current_period_end,p.name plan_name,tp.name target_plan_name,p.plan_type,p.monthly_price,p.currency,COALESCE(s.max_users,p.max_users) max_users,s.contract_amount FROM subscriptions s JOIN plans p ON p.id=s.plan_id LEFT JOIN plans tp ON tp.id=s.target_plan_id WHERE s.organization_id=? ORDER BY s.id DESC LIMIT 1", [req.tenantId]); res.json(x[0] || null); } catch (e) { next(e); } });
app.use('/api/portal/login', rateLimit({ windowMs: 900000, limit: 15, standardHeaders: true, legacyHeaders: false })); app.use('/api/portal', require('./routes/portal.routes'));
app.get('/api/v1/me', require('./middleware/api-token').authenticateApiToken, async (req, res, next) => { try { const db = require('./config/database'); const [x] = await db.execute('SELECT s.status,s.current_period_end,p.name plan_name FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.organization_id=? ORDER BY s.id DESC LIMIT 1', [req.tenantId]); res.json({ organization: { id: req.tenantId, name: req.apiToken.organization_name }, subscription: x[0] || null }); } catch (e) { next(e); } });
app.use('/api/platform', (q, s) => s.status(410).json({ error: 'L’administration de la plateforme est disponible uniquement dans le portail employé (/portal).' })); app.use('/vendor/zxing', express.static(path.join(__dirname, '../node_modules/@zxing/browser/umd'), { immutable: true, maxAge: '1y' })); app.use('/vendor/jsbarcode', express.static(path.join(__dirname, '../node_modules/jsbarcode/dist'), { immutable: true, maxAge: '1y' })); app.get('/', (q, s) => s.sendFile(path.join(__dirname, '..', 'public', 'portal.html'))); app.get('/connexion', (q, s) => s.sendFile(path.join(__dirname, '..', 'public', 'login.html'))); app.get('/inscription', (q, s) => s.sendFile(path.join(__dirname, '..', 'public', 'signup.html'))); app.get('/conditions-generales', (q, s) => s.sendFile(path.join(__dirname, '..', 'public', 'conditions-generales.html'))); app.get('/politique-confidentialite', (q, s) => s.sendFile(path.join(__dirname, '..', 'public', 'politique-confidentialite.html'))); app.get('/accord-traitement-donnees', (q, s) => s.sendFile(path.join(__dirname, '..', 'public', 'accord-traitement-donnees.html'))); app.get(['/portal', '/portal/'], (q, s) => { s.set('X-Robots-Tag', 'noindex, nofollow'); s.sendFile(path.join(__dirname, '..', 'public', 'staff.html')); }); app.get('/app', (q, s) => s.sendFile(path.join(__dirname, '..', 'public', 'index.html'))); app.use(express.static(path.join(__dirname, '..', 'public')));
app.use((q, s) => s.status(404).json({ error: 'Ressource introuvable.' })); app.use((e, q, s, n) => { console.error(e); if (e.type === 'entity.too.large') return s.status(413).json({ error: 'La requête est trop volumineuse. Réduisez la taille des données envoyées puis réessayez.' }); if (e.code === 'ER_DUP_ENTRY') return s.status(409).json({ error: 'Cette valeur existe déjà.' }); s.status(500).json({ error: 'Erreur interne du serveur.' }); }); module.exports = app;