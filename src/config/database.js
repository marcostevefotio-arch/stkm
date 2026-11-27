const mysql=require('mysql2/promise'); require('dotenv').config();
const pool=mysql.createPool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||3306),user:process.env.DB_USER,password:process.env.DB_PASSWORD,database:process.env.DB_NAME,waitForConnections:true,connectionLimit:Number(process.env.DB_CONNECTION_LIMIT||10),charset:'utf8mb4'});
pool.sqlMonitor = require('../services/sql-monitor.service').createMonitor(pool, { enabled: process.env.MONITORING_SQL_ENABLED === 'true' });
if (process.env.MONITORING_SQL_ENABLED === 'true' && process.env.NODE_ENV !== 'test') {
 const flushTimer = setInterval(() => { pool.sqlMonitor.flush(); }, 5000);
 const cleanupTimer = setInterval(() => { pool.sqlMonitor.cleanup(); }, 60000);
 flushTimer.unref(); cleanupTimer.unref(); pool.sqlMonitor.cleanup();
}
module.exports=pool;
