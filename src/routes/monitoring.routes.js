const router = require('express').Router();
const db = require('../config/database');
const httpMonitor = require('../services/http-monitor.service');
const sessionMonitor = require('../services/session-monitor.service');

router.use((req, res, next) => {
    if (!['PLATFORM_ADMIN', 'SUPPORT'].includes(req.staff?.role)) {
        return res.status(403).json({ error: 'Réservé aux administrateurs et au support de la plateforme.' });
    }
    next();
});

function validDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    if (Number(value.slice(0, 4)) < 1000 || Number(value.slice(0, 4)) > 9998) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validClient(value, allowUnidentified = false) {
    return typeof value === 'string' && (!value || (allowUnidentified && value === 'unidentified') ||
        (/^[1-9]\d{0,19}$/.test(value) && BigInt(value) <= 18446744073709551615n));
}

function validPeriod(start, end) {
    return validDate(start) && validDate(end) && start <= end &&
        (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000 <= 365;
}

function httpClient(value) {
    return value === 'unidentified' ? '0' : value || null;
}

function recommendation(status) {
    if (status === 401) return 'Vérifiez les identifiants, la session ou la clé API sans les transmettre au support.';
    if (status === 403) return 'Vérifiez les autorisations, le statut du client et les modules activés.';
    if (status === 404) return 'Vérifiez que la ressource et son adresse existent et sont accessibles.';
    if (status === 409) return 'Actualisez les données et vérifiez les doublons ou modifications concurrentes.';
    if (status === 413) return 'Réduisez la taille des données envoyées.';
    if (status === 429) return 'Attendez avant de réessayer et examinez la fréquence des appels.';
    if (status === 499) return 'La connexion a été interrompue ; vérifiez le réseau et les délais du client.';
    if (status >= 500) return 'Consultez les journaux serveur sécurisés et vérifiez la base de données et les services dépendants.';
    return 'Vérifiez les données envoyées et les conditions de l’opération, sans partager de données sensibles.';
}

router.get('/http/status', (req, res) => res.json(httpMonitor.health()));

router.use('/http', (req, res, next) => {
    if (!httpMonitor.health().enabled) return res.status(503).json({ error: 'Le suivi HTTP est désactivé. Appliquez d’abord sa migration, puis activez MONITORING_HTTP_ENABLED.' });
    next();
});

router.get('/http/live', async (req, res, next) => {
    const client = req.query.client === undefined ? '' : req.query.client;
    const granularities = {
        second: { step: 1000, format: '%Y-%m-%d %H:%i:%s' },
        minute: { step: 60000, format: '%Y-%m-%d %H:%i:00' },
        hour: { step: 3600000, format: '%Y-%m-%d %H:00:00' }
    };
    const granularity = req.query.granularity || 'minute';
    if (!validClient(client, true) || typeof granularity !== 'string' || !Object.hasOwn(granularities, granularity)) {
        return res.status(400).json({ error: 'Filtre de suivi HTTP invalide.' });
    }
    const selected = httpClient(client), { step, format } = granularities[granularity];
    const now = new Date(), lastBucket = Math.floor(now.getTime() / step) * step;
    const sqlDate = timestamp => new Date(timestamp).toISOString().slice(0, 23).replace('T', ' ');
    const range = [sqlDate(lastBucket - 59 * step), sqlDate(lastBucket + step), selected, selected];
    try {
        const [series, totals] = await Promise.all([
            db.execute(
                `SELECT DATE_FORMAT(occurred_at,'${format}') bucket,COUNT(*) requests,
                        SUM(status BETWEEN 200 AND 299) successes,SUM(status>=400) errors
                 FROM platform_http_events WHERE occurred_at>=? AND occurred_at<? AND (? IS NULL OR organization_id=?)
                 GROUP BY bucket ORDER BY bucket`, range),
            db.execute(
                `SELECT COUNT(*) requests,COALESCE(SUM(status BETWEEN 200 AND 299),0) successes,
                        COALESCE(SUM(status>=400),0) errors,COALESCE(SUM(status<200 OR status BETWEEN 300 AND 399),0) other,
                        AVG(duration_ms) average_ms
                 FROM platform_http_events WHERE occurred_at>=? AND occurred_at<? AND (? IS NULL OR organization_id=?)`, range)
        ]);
        res.json({ granularity, timezone: 'UTC', server_now: now.toISOString(), health: httpMonitor.health(), series: series[0], totals: totals[0][0] });
    } catch (error) { next(error); }
});

router.get('/http/daily', async (req, res, next) => {
    const { start, end } = req.query, client = req.query.client === undefined ? '' : req.query.client;
    if (!validPeriod(start, end) || !validClient(client, true)) return res.status(400).json({ error: 'Choisissez une période et un client valides.' });
    const selected = httpClient(client);
    try {
        const [items] = await db.execute(
            `SELECT DATE_FORMAT(day,'%Y-%m-%d') day,SUM(requests) requests,SUM(successes) successes,
                    SUM(client_errors) client_errors,SUM(server_errors) server_errors,SUM(other) other,
                    SUM(duration_total_ms) duration_total_ms
             FROM platform_http_daily WHERE day>=? AND day<=? AND day>=DATE_SUB(UTC_DATE(),INTERVAL 364 DAY) AND (? IS NULL OR organization_id=?)
             GROUP BY day ORDER BY day`, [start, end, selected, selected]);
        res.json({ timezone: 'UTC', health: httpMonitor.health(), items });
    } catch (error) { next(error); }
});

router.get('/http/events', async (req, res, next) => {
    const { start, end } = req.query, client = req.query.client === undefined ? '' : req.query.client;
    const outcome = req.query.outcome || 'all', offset = req.query.offset || '0';
    const outcomes = { all: '1=1', success: 'e.status BETWEEN 200 AND 299', error: 'e.status>=400', other: '(e.status<200 OR e.status BETWEEN 300 AND 399)' };
    if (!validPeriod(start, end) || !validClient(client, true) || typeof outcome !== 'string' || !Object.hasOwn(outcomes, outcome) ||
        typeof offset !== 'string' || !/^\d{1,7}$/.test(offset) || Number(offset) > 1000000) {
        return res.status(400).json({ error: 'Filtre de journal HTTP invalide.' });
    }
    const selected = httpClient(client), values = [start, end, selected, selected];
    const where = `e.occurred_at>=? AND e.occurred_at<DATE_ADD(?,INTERVAL 1 DAY) AND e.occurred_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 30 DAY) AND (? IS NULL OR e.organization_id=?) AND ${outcomes[outcome]}`;
    try {
        const [rows, count] = await Promise.all([
            db.execute(
                `SELECT e.id,e.organization_id,o.name organization_name,DATE_FORMAT(e.occurred_at,'%Y-%m-%d %H:%i:%s.%f') occurred_at,
                        e.method,e.resource,e.status,e.duration_ms
                 FROM platform_http_events e LEFT JOIN organizations o ON o.id=e.organization_id
                 WHERE ${where} ORDER BY e.occurred_at DESC,e.id DESC LIMIT 50 OFFSET ?`, [...values, Number(offset)]),
            db.execute(`SELECT COUNT(*) total FROM platform_http_events e WHERE ${where}`, values)
        ]);
        res.json({ items: rows[0].map(row => ({ ...row, recommendation: Number(row.status) >= 400 ? recommendation(Number(row.status)) : null })), total: Number(count[0][0].total), offset: Number(offset), limit: 50, timezone: 'UTC' });
    } catch (error) { next(error); }
});

function sqlRecommendation(code) {
    if (code === 'ER_DUP_ENTRY') return 'Vérifiez les doublons et les contraintes d’unicité avant de réessayer.';
    if (code === 'ER_NO_REFERENCED_ROW_2' || code === 'ER_ROW_IS_REFERENCED_2') return 'Vérifiez les références entre les données concernées.';
    if (code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT') return 'Examinez les transactions concurrentes et les verrous ; réessayez si l’opération le permet.';
    if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', 'ER_CON_COUNT_ERROR'].includes(code)) return 'Vérifiez la disponibilité de MySQL, le réseau et les connexions au pool.';
    if (['ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_BAD_DB_ERROR'].includes(code)) return 'Vérifiez la configuration et les droits de connexion à la base sans partager les identifiants.';
    if (['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR', 'ER_PARSE_ERROR'].includes(code)) return 'Vérifiez la version du schéma et les migrations, puis consultez les journaux serveur sécurisés.';
    return 'Consultez les journaux serveur sécurisés et vérifiez la base de données.';
}

router.get('/sql/status', (req, res) => res.json(db.sqlMonitor.health()));
router.use('/sql', (req, res, next) => {
    if (!db.sqlMonitor.health().enabled) return res.status(503).json({ error: 'Le suivi SQL est désactivé. Appliquez d’abord sa migration, puis activez MONITORING_SQL_ENABLED.' });
    next();
});

router.get('/sql/live', async (req, res, next) => {
    const client = req.query.client === undefined ? '' : req.query.client;
    const granularities = {
        second: { step: 1000, format: '%Y-%m-%d %H:%i:%s' },
        minute: { step: 60000, format: '%Y-%m-%d %H:%i:00' },
        hour: { step: 3600000, format: '%Y-%m-%d %H:00:00' }
    };
    const granularity = req.query.granularity || 'minute';
    if (!validClient(client, true) || typeof granularity !== 'string' || !Object.hasOwn(granularities, granularity)) return res.status(400).json({ error: 'Filtre de suivi SQL invalide.' });
    const selected = httpClient(client), { step, format } = granularities[granularity];
    const now = new Date(), lastBucket = Math.floor(now.getTime() / step) * step;
    const sqlDate = timestamp => new Date(timestamp).toISOString().slice(0, 23).replace('T', ' ');
    const range = [sqlDate(lastBucket - 59 * step), sqlDate(lastBucket + step), selected, selected];
    try {
        const [series, totals] = await Promise.all([
            db.execute(
                `SELECT DATE_FORMAT(occurred_at,'${format}') bucket,COUNT(*) requests,
                        SUM(success=1) successes,SUM(success=0) errors
                 FROM platform_sql_events WHERE occurred_at>=? AND occurred_at<? AND (? IS NULL OR organization_id=?)
                 GROUP BY bucket ORDER BY bucket`, range),
            db.execute(
                `SELECT COUNT(*) requests,COALESCE(SUM(success=1),0) successes,
                        COALESCE(SUM(success=0),0) errors,AVG(duration_ms) average_ms
                 FROM platform_sql_events WHERE occurred_at>=? AND occurred_at<? AND (? IS NULL OR organization_id=?)`, range)
        ]);
        res.json({ granularity, timezone: 'UTC', server_now: now.toISOString(), health: db.sqlMonitor.health(), series: series[0], totals: totals[0][0] });
    } catch (error) { next(error); }
});

router.get('/sql/daily', async (req, res, next) => {
    const { start, end } = req.query, client = req.query.client === undefined ? '' : req.query.client;
    if (!validPeriod(start, end) || !validClient(client, true)) return res.status(400).json({ error: 'Choisissez une période et un client valides.' });
    const selected = httpClient(client);
    try {
        const [items] = await db.execute(
            `SELECT DATE_FORMAT(day,'%Y-%m-%d') day,SUM(requests) requests,SUM(successes) successes,
                    SUM(errors) errors,SUM(duration_total_ms) duration_total_ms
             FROM platform_sql_daily WHERE day>=? AND day<=? AND day>=DATE_SUB(UTC_DATE(),INTERVAL 364 DAY) AND (? IS NULL OR organization_id=?)
             GROUP BY day ORDER BY day`, [start, end, selected, selected]);
        res.json({ timezone: 'UTC', health: db.sqlMonitor.health(), items });
    } catch (error) { next(error); }
});

router.get('/sql/events', async (req, res, next) => {
    const { start, end } = req.query, client = req.query.client === undefined ? '' : req.query.client;
    const outcome = req.query.outcome || 'all', offset = req.query.offset || '0';
    const outcomes = { all: '1=1', success: 'e.success=1', error: 'e.success=0' };
    if (!validPeriod(start, end) || !validClient(client, true) || typeof outcome !== 'string' || !Object.hasOwn(outcomes, outcome) ||
        typeof offset !== 'string' || !/^\d{1,7}$/.test(offset) || Number(offset) > 1000000) {
        return res.status(400).json({ error: 'Filtre de journal SQL invalide.' });
    }
    const selected = httpClient(client), values = [start, end, selected, selected];
    const where = `e.occurred_at>=? AND e.occurred_at<DATE_ADD(?,INTERVAL 1 DAY) AND e.occurred_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 30 DAY) AND (? IS NULL OR e.organization_id=?) AND ${outcomes[outcome]}`;
    try {
        const [rows, count] = await Promise.all([
            db.execute(
                `SELECT e.id,e.organization_id,o.name organization_name,DATE_FORMAT(e.occurred_at,'%Y-%m-%d %H:%i:%s.%f') occurred_at,
                        e.operation,e.success,e.error_code,e.duration_ms
                 FROM platform_sql_events e LEFT JOIN organizations o ON o.id=e.organization_id
                 WHERE ${where} ORDER BY e.occurred_at DESC,e.id DESC LIMIT 50 OFFSET ?`, [...values, Number(offset)]),
            db.execute(`SELECT COUNT(*) total FROM platform_sql_events e WHERE ${where}`, values)
        ]);
        res.json({ items: rows[0].map(row => ({ ...row, recommendation: Number(row.success) === 0 ? sqlRecommendation(row.error_code) : null })), total: Number(count[0][0].total), offset: Number(offset), limit: 50, timezone: 'UTC' });
    } catch (error) { next(error); }
});

router.get('/sessions/status', (req, res) => res.json(sessionMonitor.health()));
router.get('/sessions/report', async (req, res, next) => {
    if (!sessionMonitor.health().enabled) return res.status(503).json({ error: 'Le suivi des sessions est désactivé. Appliquez d’abord sa migration, puis activez MONITORING_SESSIONS_ENABLED.' });
    const { start, end } = req.query, client = req.query.client === undefined ? '' : req.query.client;
    if (!validPeriod(start, end) || !validClient(client)) return res.status(400).json({ error: 'Choisissez une période et un client valides.' });
    const selected = client || null, period = [start, end, selected, selected];
    try {
        const [rows] = await db.execute(
            `SELECT COALESCE(SUM(d.logins),0) logins,
                    COALESCE(SUM(d.completed+COALESCE(p.expired,0)),0) completed,
                    COALESCE(SUM(d.duration_total_ms+COALESCE(p.expired_duration,0)),0) duration_total_ms,
                    COALESCE(SUM(COALESCE(p.ongoing,0)),0) ongoing,
                    DATE_FORMAT(MAX(d.last_login_at),'%Y-%m-%d %H:%i:%s.%f') last_login_at
             FROM platform_user_session_daily d
             LEFT JOIN (
                 SELECT DATE(started_at) day,organization_id,
                        SUM(expires_at<=UTC_TIMESTAMP(3)) expired,
                        SUM(IF(expires_at<=UTC_TIMESTAMP(3),GREATEST(0,TIMESTAMPDIFF(MICROSECOND,started_at,expires_at) DIV 1000),0)) expired_duration,
                        SUM(expires_at>UTC_TIMESTAMP(3)) ongoing
                 FROM platform_user_sessions
                 WHERE ended_at IS NULL AND started_at>=? AND started_at<DATE_ADD(?,INTERVAL 1 DAY)
                       AND (? IS NULL OR organization_id=?)
                 GROUP BY DATE(started_at),organization_id
             ) p ON p.day=d.day AND p.organization_id=d.organization_id
             WHERE d.day>=? AND d.day<=? AND d.day>=DATE_SUB(UTC_DATE(),INTERVAL 364 DAY)
                   AND (? IS NULL OR d.organization_id=?)`, [...period, ...period]);
        res.json({ timezone: 'UTC', health: sessionMonitor.health(), ...rows[0] });
    } catch (error) { next(error); }
});

router.get('/clients', async (req, res, next) => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
    try {
        const [items] = await db.execute(
            'SELECT id,name FROM organizations WHERE name LIKE ? ORDER BY name,id LIMIT 50',
            [`%${query}%`]
        );
        res.json({ items });
    } catch (error) {
        next(error);
    }
});

router.get('/report', async (req, res, next) => {
    const { start, end } = req.query;
    const client = req.query.client === undefined ? '' : req.query.client;
    if (!validPeriod(start, end)) {
        return res.status(400).json({ error: 'Choisissez une période valide de 366 jours maximum.' });
    }
    if (!validClient(client)) {
        return res.status(400).json({ error: 'Identifiant client invalide.' });
    }

    try {
        if (client) {
            const [clients] = await db.execute('SELECT id FROM organizations WHERE id=?', [client]);
            if (!clients.length) return res.status(404).json({ error: 'Client introuvable.' });
        }
        const clientId = client || null;
        const period = [start, end, clientId, clientId];
        const snapshot = [clientId, clientId];
        const [traffic, sales, payments, cash, stock, subscriptions, users] = await Promise.all([
            db.execute(
                `SELECT DATE_FORMAT(day,'%Y-%m-%d') day,SUM(requests) requests,
                        SUM(client_errors) client_errors,SUM(server_errors) server_errors
                 FROM tenant_traffic_daily
                 WHERE day>=? AND day<=? AND (? IS NULL OR organization_id=?)
                 GROUP BY day ORDER BY day`, period),
            db.execute(
                `SELECT COALESCE(os.currency,'XAF') currency,COUNT(*) invoice_count,COALESCE(SUM(i.total_amount),0) total
                 FROM sales_invoices i LEFT JOIN organization_settings os ON os.organization_id=i.organization_id
                 WHERE i.created_at>=? AND i.created_at<DATE_ADD(?,INTERVAL 1 DAY)
                   AND (? IS NULL OR i.organization_id=?) AND i.status<>'cancelled'
                 GROUP BY COALESCE(os.currency,'XAF') ORDER BY currency`, period),
            db.execute(
                `SELECT COALESCE(os.currency,'XAF') currency,COUNT(*) payment_count,COALESCE(SUM(p.amount),0) total
                 FROM sales_payments p JOIN sales_invoices i ON i.id=p.invoice_id
                 LEFT JOIN organization_settings os ON os.organization_id=i.organization_id
                 WHERE p.created_at>=? AND p.created_at<DATE_ADD(?,INTERVAL 1 DAY)
                   AND (? IS NULL OR i.organization_id=?)
                 GROUP BY COALESCE(os.currency,'XAF') ORDER BY currency`, period),
            db.execute(
                `SELECT COALESCE(os.currency,'XAF') currency,m.movement_type,COUNT(*) movement_count,COALESCE(SUM(m.amount),0) total
                 FROM cash_movements m LEFT JOIN organization_settings os ON os.organization_id=m.organization_id
                 WHERE m.created_at>=? AND m.created_at<DATE_ADD(?,INTERVAL 1 DAY)
                   AND (? IS NULL OR m.organization_id=?)
                 GROUP BY COALESCE(os.currency,'XAF'),m.movement_type ORDER BY currency,m.movement_type`, period),
            db.execute(
                `SELECT COUNT(*) products,COALESCE(SUM(quantity_on_hand<=reorder_level),0) low_stock
                 FROM products WHERE is_active=1 AND (? IS NULL OR organization_id=?)`, snapshot),
            db.execute(
                `SELECT s.status,COUNT(*) total FROM (
                    SELECT status,ROW_NUMBER() OVER (PARTITION BY organization_id ORDER BY id DESC) position
                    FROM subscriptions WHERE (? IS NULL OR organization_id=?)
                 ) s WHERE s.position=1 GROUP BY s.status ORDER BY s.status`, snapshot),
            db.execute(
                `SELECT COUNT(*) total,COALESCE(SUM(is_active=1),0) active
                 FROM users WHERE (? IS NULL OR organization_id=?)`, snapshot)
        ]);
        res.json({
            start, end, client: clientId,
            traffic: traffic[0], sales: sales[0], payments: payments[0], cash: cash[0],
            stock: stock[0][0], subscriptions: subscriptions[0], users: users[0][0]
        });
    } catch (error) {
        next(error);
    }
});

module.exports = router;
