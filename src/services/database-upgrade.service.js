const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const db = require('../config/database');

const backupDirectory = path.join(__dirname, '../../storage/database-backups');
const lockName = 'redams_schema_migrations';
const migrations = [{
    id: '2026110501_promotion_plan_scope',
    description: 'Cibler une promotion sur un forfait précis ou sur tous les forfaits.',
    definition: 'Add nullable platform_promotions.plan_id BIGINT UNSIGNED and its FK to plans.id.',
    async inspect(connection) {
        const [tables] = await connection.execute(
            `SELECT TABLE_NAME FROM information_schema.TABLES
             WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('plans','platform_promotions')`
        );
        const existingTables = new Set(tables.map(row => row.TABLE_NAME));
        if (!existingTables.has('plans') || !existingTables.has('platform_promotions')) {
            return { ready: false, reason: 'Les tables plans et platform_promotions doivent exister. Exécutez d’abord npm run db:init.', steps: [] };
        }
        const [columns] = await connection.execute(
            `SELECT COLUMN_TYPE,IS_NULLABLE FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='platform_promotions' AND COLUMN_NAME='plan_id'`
        );
        if (columns.length && (String(columns[0].COLUMN_TYPE).toLowerCase() !== 'bigint unsigned' || columns[0].IS_NULLABLE !== 'YES')) {
            return { ready: false, reason: 'La colonne platform_promotions.plan_id existe avec une définition inattendue.', steps: [] };
        }
        const [foreignKeys] = await connection.execute(
            `SELECT REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME
             FROM information_schema.KEY_COLUMN_USAGE
             WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='platform_promotions'
               AND COLUMN_NAME='plan_id' AND REFERENCED_TABLE_NAME IS NOT NULL`
        );
        if (foreignKeys.some(row => row.REFERENCED_TABLE_NAME !== 'plans' || row.REFERENCED_COLUMN_NAME !== 'id')) {
            return { ready: false, reason: 'Une clé étrangère incompatible existe déjà pour platform_promotions.plan_id.', steps: [] };
        }
        const steps = [];
        if (!columns.length) steps.push({ action: 'add_column', description: 'Ajouter plan_id nullable à platform_promotions.' });
        if (!foreignKeys.length) steps.push({ action: 'add_foreign_key', description: 'Relier plan_id à plans.id.' });
        return { ready: true, reason: null, steps };
    },
    async apply(connection, steps) {
        for (const step of steps) {
            if (step.action === 'add_column') {
                await connection.execute('ALTER TABLE platform_promotions ADD COLUMN plan_id BIGINT UNSIGNED NULL');
            } else if (step.action === 'add_foreign_key') {
                await connection.execute('ALTER TABLE platform_promotions ADD CONSTRAINT fk_promotion_plan FOREIGN KEY (plan_id) REFERENCES plans(id)');
            }
        }
    }
},{
    id: '2026110601_product_purchase_cost',
    description: 'Ajouter le coût moyen des produits, inconnu pour les stocks existants.',
    definition: 'Add nullable products.purchase_cost DECIMAL(18,4).',
    async inspect(connection) {
        const [tables] = await connection.execute(
            "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='products'"
        );
        if (!tables.length) return { ready: false, reason: 'La table products est absente.', steps: [] };
        const [columns] = await connection.execute(
            "SELECT COLUMN_TYPE,IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='products' AND COLUMN_NAME='purchase_cost'"
        );
        if (columns.length && (String(columns[0].COLUMN_TYPE).toLowerCase() !== 'decimal(18,4)' || columns[0].IS_NULLABLE !== 'YES')) {
            return { ready: false, reason: 'La colonne products.purchase_cost possède une définition incompatible.', steps: [] };
        }
        return { ready: true, reason: null, steps: columns.length ? [] : [{ action: 'add_column', description: 'Ajouter le coût moyen nullable des produits.' }] };
    },
    async apply(connection, steps) {
        for (const step of steps) if (step.action === 'add_column') {
            await connection.execute('ALTER TABLE products ADD COLUMN purchase_cost DECIMAL(18,4) NULL');
        }
    }
},{
    id: '2026110602_accounting_book',
    description: 'Créer le socle des comptes et écritures comptables par établissement.',
    // Identifier quoting fixes MySQL syntax without changing the existing column or migration signature.
    definition: fs.readFileSync(path.join(__dirname, '../../database/schema.sql'), 'utf8').split(/;\s*(?:\r?\n|$)/).filter(value => /CREATE TABLE IF NOT EXISTS accounting_(books|entries) \(/.test(value)).join(';\n').replace('`lines` JSON NOT NULL', 'lines JSON NOT NULL'),
    async inspect(connection) {
        const [tables] = await connection.execute(
            "SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('accounting_books','accounting_entries')"
        );
        const existing = new Map(tables.filter(row => ['accounting_books','accounting_entries'].includes(row.TABLE_NAME)).map(row => [row.TABLE_NAME, row.ENGINE]));
        if ([...existing.values()].some(engine => String(engine).toLowerCase() !== 'innodb')) {
            return { ready: false, reason: 'Une table comptable existante utilise un moteur incompatible.', steps: [] };
        }
        if (existing.size) {
            const [columns] = await connection.execute(
                "SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('accounting_books','accounting_entries')"
            );
            const expected = {
                accounting_books: { organization_id: 'bigint unsigned', opening_date: 'date', accounts: 'json', created_by: 'bigint unsigned', created_at: 'timestamp' },
                accounting_entries: { id: 'bigint unsigned', organization_id: 'bigint unsigned', entry_date: 'date', kind: "enum('opening','normal')", status: "enum('draft','posted')", description: 'varchar(500)', lines: 'json', created_by: 'bigint unsigned', created_at: 'timestamp' }
            };
            for (const [table, fields] of Object.entries(expected)) if (existing.has(table)) {
                const actual = columns.filter(column => column.TABLE_NAME === table);
                if (actual.length !== Object.keys(fields).length || actual.some(column => fields[column.COLUMN_NAME] !== String(column.COLUMN_TYPE).toLowerCase() || column.IS_NULLABLE !== 'NO')) {
                    return { ready: false, reason: `La structure de ${table} est incompatible.`, steps: [] };
                }
                if (table === 'accounting_entries' && (!actual.find(column => column.COLUMN_NAME === 'id').EXTRA.includes('auto_increment') ||
                    actual.find(column => column.COLUMN_NAME === 'status').COLUMN_DEFAULT !== 'draft')) {
                    return { ready: false, reason: 'Les propriétés des écritures comptables sont incompatibles.', steps: [] };
                }
            }
            const [keys] = await connection.execute(
                "SELECT TABLE_NAME,COLUMN_NAME,REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('accounting_books','accounting_entries') AND REFERENCED_TABLE_NAME IS NOT NULL"
            );
            const required = [
                ['accounting_books','organization_id','organizations','id'], ['accounting_books','created_by','users','id'],
                ['accounting_entries','organization_id','accounting_books','organization_id'], ['accounting_entries','created_by','users','id']
            ];
            if (required.some(([table,column,parent,parentColumn]) => existing.has(table) && !keys.some(key => key.TABLE_NAME === table && key.COLUMN_NAME === column && key.REFERENCED_TABLE_NAME === parent && key.REFERENCED_COLUMN_NAME === parentColumn))) {
                return { ready: false, reason: 'Une clé étrangère comptable est absente ou incompatible.', steps: [] };
            }
            const [indexes] = await connection.execute(
                "SELECT TABLE_NAME,INDEX_NAME,COLUMN_NAME,SEQ_IN_INDEX,NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('accounting_books','accounting_entries')"
            );
            const requiredIndexes = [
                ['accounting_books','PRIMARY',['organization_id'],0],
                ['accounting_entries','PRIMARY',['id'],0],
                ['accounting_entries','idx_accounting_entries_tenant_date',['organization_id','entry_date','id'],1]
            ];
            for (const [table,name,fields,nonUnique] of requiredIndexes) if (existing.has(table)) {
                const rows = indexes.filter(row => row.TABLE_NAME === table && row.INDEX_NAME === name).sort((a,b) => a.SEQ_IN_INDEX-b.SEQ_IN_INDEX);
                if (rows.length !== fields.length || rows.some((row,index) => row.COLUMN_NAME !== fields[index] || Number(row.NON_UNIQUE) !== nonUnique)) {
                    return { ready: false, reason: `Un index de ${table} est absent ou incompatible.`, steps: [] };
                }
            }
        }
        return { ready: true, reason: null, steps: ['accounting_books','accounting_entries'].filter(table => !existing.has(table)).map(table => ({ action: 'create_table', table, description: `Créer ${table}.` })) };
    },
    async apply(connection, steps) {
        const sql = await fs.promises.readFile(path.join(__dirname, '../../database/schema.sql'), 'utf8');
        const statements = sql.split(/;\s*(?:\r?\n|$)/).map(value => value.trim());
        for (const step of steps) {
            if (step.action !== 'create_table' || !['accounting_books','accounting_entries'].includes(step.table)) throw new Error('Étape de migration comptable invalide.');
            const statement = statements.find(value => value.startsWith(`CREATE TABLE IF NOT EXISTS ${step.table} (`));
            if (!statement) throw new Error(`Définition ${step.table} introuvable.`);
            await connection.execute(statement);
        }
    }
},{
    id: '2026110603_sale_unit_purchase_cost',
    description: 'Conserver le coût moyen connu au moment de chaque vente, sans reconstituer le passé.',
    definition: 'Add nullable sales_invoice_items.unit_purchase_cost DECIMAL(18,4).',
    async inspect(connection) {
        const [tables] = await connection.execute(
            "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='sales_invoice_items'"
        );
        if (!tables.some(row => row.TABLE_NAME === 'sales_invoice_items')) return { ready: false, reason: 'La table sales_invoice_items est absente.', steps: [] };
        const [columns] = await connection.execute(
            "SELECT COLUMN_TYPE,IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='sales_invoice_items' AND COLUMN_NAME='unit_purchase_cost'"
        );
        if (columns.length && (String(columns[0].COLUMN_TYPE).toLowerCase() !== 'decimal(18,4)' || columns[0].IS_NULLABLE !== 'YES')) {
            return { ready: false, reason: 'La colonne sales_invoice_items.unit_purchase_cost possède une définition incompatible.', steps: [] };
        }
        return { ready: true, reason: null, steps: columns.length ? [] : [{ action: 'add_column', description: 'Ajouter le coût unitaire historique nullable des lignes de vente.' }] };
    },
    async apply(connection, steps) {
        for (const step of steps) {
            if (step.action !== 'add_column') throw new Error('Étape de migration du coût de vente invalide.');
            await connection.execute('ALTER TABLE sales_invoice_items ADD COLUMN unit_purchase_cost DECIMAL(18,4) NULL');
        }
    }
},{
    id: '2026110604_accountant_role',
    description: 'Ajouter le rôle expert-comptable limité à son établissement.',
    definition: "Extend users.role enum with ACCOUNTANT while preserving existing roles and default.",
    async inspect(connection) {
        const [columns] = await connection.execute(
            "SELECT COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='role'"
        );
        if (columns.length !== 1) return { ready: false, reason: 'La colonne users.role est absente ou ambiguë.', steps: [] };
        const column = columns[0], type = String(column.COLUMN_TYPE).toLowerCase();
        const original = "enum('owner','admin','pharmacist','storekeeper','cashier','viewer','super_admin')";
        const extended = "enum('owner','admin','pharmacist','storekeeper','cashier','viewer','super_admin','accountant')";
        if (![original, extended].includes(type) || column.IS_NULLABLE !== 'NO' || String(column.COLUMN_DEFAULT).toUpperCase() !== 'VIEWER') {
            return { ready: false, reason: 'La définition du rôle utilisateur est incompatible.', steps: [] };
        }
        return { ready: true, reason: null, steps: type === original ? [{ action: 'extend_role', description: 'Ajouter le rôle ACCOUNTANT sans modifier les rôles existants.' }] : [] };
    },
    async apply(connection, steps) {
        for (const step of steps) {
            if (step.action !== 'extend_role') throw new Error('Étape de migration du rôle expert invalide.');
            await connection.execute("ALTER TABLE users MODIFY role ENUM('OWNER','ADMIN','PHARMACIST','STOREKEEPER','CASHIER','VIEWER','SUPER_ADMIN','ACCOUNTANT') NOT NULL DEFAULT 'VIEWER'");
        }
    }
},{
    id: '2026110605_accounting_review',
    description: 'Ajouter les versions figées des rapports comptables pour révision.',
    definition: fs.readFileSync(path.join(__dirname, '../../database/accounting-review.sql'), 'utf8'),
    async inspect(connection) {
        const [tables] = await connection.execute(
            "SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('accounting_books','users','accounting_review_snapshots')"
        );
        const existing = new Map(tables.map(row => [row.TABLE_NAME, String(row.ENGINE).toLowerCase()]));
        if (!existing.has('accounting_books') || !existing.has('users')) return { ready: false, reason: 'Le dossier comptable et les utilisateurs doivent exister.', steps: [] };
        if (!existing.has('accounting_review_snapshots')) return { ready: true, reason: null, steps: [{ action: 'create_table', description: 'Créer les versions de révision comptable.' }] };
        if (existing.get('accounting_review_snapshots') !== 'innodb') return { ready: false, reason: 'Le moteur de la table des révisions est incompatible.', steps: [] };
        const [columns] = await connection.execute(
            "SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='accounting_review_snapshots'"
        );
        const expected = {
            id: ['bigint unsigned','NO'], organization_id: ['bigint unsigned','NO'], preliminary_id: ['bigint unsigned','YES'],
            status: ["enum('preliminary','final')",'NO'], period_from: ['date','NO'], period_to: ['date','NO'],
            snapshot_text: ['longtext','NO'], snapshot_hash: ['char(64)','NO'], created_by: ['bigint unsigned','NO'], created_at: ['timestamp','NO']
        };
        if (columns.length !== Object.keys(expected).length || columns.some(row => !expected[row.COLUMN_NAME] ||
            expected[row.COLUMN_NAME][0] !== String(row.COLUMN_TYPE).toLowerCase() || expected[row.COLUMN_NAME][1] !== row.IS_NULLABLE) ||
            !columns.find(row => row.COLUMN_NAME === 'id').EXTRA.includes('auto_increment')) {
            return { ready: false, reason: 'Les colonnes de la table des révisions sont incompatibles.', steps: [] };
        }
        const [indexes] = await connection.execute(
            "SELECT INDEX_NAME,COLUMN_NAME,SEQ_IN_INDEX,NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='accounting_review_snapshots'"
        );
        for (const [name, fields, nonUnique] of [['PRIMARY',['id'],0],['uq_accounting_review_final',['preliminary_id'],0],['idx_accounting_review_tenant',['organization_id','id'],1]]) {
            const rows = indexes.filter(row => row.INDEX_NAME === name).sort((a,b) => a.SEQ_IN_INDEX-b.SEQ_IN_INDEX);
            if (rows.length !== fields.length || rows.some((row,index) => row.COLUMN_NAME !== fields[index] || Number(row.NON_UNIQUE) !== nonUnique)) return { ready: false, reason: 'Un index des révisions est absent ou incompatible.', steps: [] };
        }
        const [keys] = await connection.execute(
            "SELECT COLUMN_NAME,REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='accounting_review_snapshots' AND REFERENCED_TABLE_NAME IS NOT NULL"
        );
        for (const [column, table, field] of [['organization_id','accounting_books','organization_id'],['created_by','users','id'],['preliminary_id','accounting_review_snapshots','id']]) {
            if (!keys.some(row => row.COLUMN_NAME === column && row.REFERENCED_TABLE_NAME === table && row.REFERENCED_COLUMN_NAME === field)) return { ready: false, reason: 'Une référence des révisions est absente ou incompatible.', steps: [] };
        }
        return { ready: true, reason: null, steps: [] };
    },
    async apply(connection, steps) {
        for (const step of steps) {
            if (step.action !== 'create_table') throw new Error('Étape de migration des révisions invalide.');
            await connection.execute(fs.readFileSync(path.join(__dirname, '../../database/accounting-review.sql'), 'utf8').trim());
        }
    }
},{
    id: '2026110701_separate_sale_payment',
    description: 'Séparer la vente et l’encaissement par établissement, sans modifier les ventes existantes.',
    definition: 'Add organization_settings.separate_sale_payment and sales_invoices.separate_cashier as TINYINT(1) NOT NULL DEFAULT 0.',
    async inspect(connection) {
        const [tables] = await connection.execute("SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('organization_settings','sales_invoices')");
        const existing = new Map(tables.map(row => [row.TABLE_NAME, String(row.ENGINE).toLowerCase()]));
        if (['organization_settings','sales_invoices'].some(table => existing.get(table) !== 'innodb')) return { ready: false, reason: 'Les tables des paramètres et des ventes doivent exister avec le moteur InnoDB.', steps: [] };
        const [columns] = await connection.execute("SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND ((TABLE_NAME='organization_settings' AND COLUMN_NAME='separate_sale_payment') OR (TABLE_NAME='sales_invoices' AND COLUMN_NAME='separate_cashier'))");
        const fields = [['organization_settings','separate_sale_payment'],['sales_invoices','separate_cashier']];
        const steps = [];
        for (const [table, column] of fields) {
            const row = columns.find(item => item.TABLE_NAME === table && item.COLUMN_NAME === column);
            if (row && (String(row.COLUMN_TYPE).toLowerCase() !== 'tinyint(1)' || row.IS_NULLABLE !== 'NO' || String(row.COLUMN_DEFAULT) !== '0')) return { ready: false, reason: `La colonne ${table}.${column} est incompatible.`, steps: [] };
            if (!row) steps.push({ action: 'add_column', table, column, description: `Ajouter ${table}.${column}, désactivé par défaut.` });
        }
        return { ready: true, reason: null, steps };
    },
    async apply(connection, steps) {
        for (const step of steps) {
            if (step.action !== 'add_column' || ![['organization_settings','separate_sale_payment'],['sales_invoices','separate_cashier']].some(([table,column]) => table === step.table && column === step.column)) throw new Error('Étape de migration des ventes invalide.');
            await connection.execute(`ALTER TABLE \`${step.table}\` ADD COLUMN \`${step.column}\` TINYINT(1) NOT NULL DEFAULT 0`);
        }
    }
},{
    id: '2026110702_merge_pharmacist_storekeeper',
    description: 'Fusion réversible des droits pharmacien et gestionnaire de stock, désactivée par défaut.',
    definition: 'Add organization_settings.merge_pharmacist_storekeeper TINYINT(1) NOT NULL DEFAULT 0; preserve users.role.',
    async inspect(connection) {
        const [tables] = await connection.execute("SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='organization_settings'");
        if (!tables.length || String(tables[0].ENGINE).toLowerCase() !== 'innodb') return { ready: false, reason: 'La table des paramètres doit exister avec le moteur InnoDB.', steps: [] };
        const [columns] = await connection.execute("SELECT COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='organization_settings' AND COLUMN_NAME='merge_pharmacist_storekeeper'");
        const column = columns[0];
        if (column && (String(column.COLUMN_TYPE).toLowerCase() !== 'tinyint(1)' || column.IS_NULLABLE !== 'NO' || String(column.COLUMN_DEFAULT) !== '0')) return { ready: false, reason: 'La colonne de fusion des rôles est incompatible.', steps: [] };
        return { ready: true, reason: null, steps: column ? [] : [{ action: 'add_column', table: 'organization_settings', column: 'merge_pharmacist_storekeeper', description: 'Ajouter la fusion des rôles, désactivée par défaut.' }] };
    },
    async apply(connection, steps) {
        for (const step of steps) {
            if (step.action !== 'add_column' || step.table !== 'organization_settings' || step.column !== 'merge_pharmacist_storekeeper') throw new Error('Étape de fusion des rôles invalide.');
            await connection.execute('ALTER TABLE `organization_settings` ADD COLUMN `merge_pharmacist_storekeeper` TINYINT(1) NOT NULL DEFAULT 0');
        }
    }
},{
    id: '2026111201_database_logo_storage',
    description: 'Stocker les logos des établissements dans MySQL pour les conserver lors des déploiements.',
    definition: 'Add nullable organization_settings.logo_mime_type VARCHAR(30) and logo_data LONGBLOB.',
    async inspect(connection) {
        const [tables] = await connection.execute(
            "SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='organization_settings'"
        );
        if (!tables.length || String(tables[0].ENGINE).toLowerCase() !== 'innodb') {
            return { ready: false, reason: 'La table organization_settings doit exister avec le moteur InnoDB.', steps: [] };
        }
        const [columns] = await connection.execute(
            "SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='organization_settings' AND COLUMN_NAME IN ('logo_mime_type','logo_data')"
        );
        const expected = { logo_mime_type: 'varchar(30)', logo_data: 'longblob' };
        const steps = [];
        for (const [column, type] of Object.entries(expected)) {
            const existing = columns.find(item => item.COLUMN_NAME === column);
            if (existing && (String(existing.COLUMN_TYPE).toLowerCase() !== type || existing.IS_NULLABLE !== 'YES')) {
                return { ready: false, reason: `La colonne organization_settings.${column} possède une définition incompatible.`, steps: [] };
            }
            if (!existing) steps.push({ action: 'add_column', table: 'organization_settings', column, description: `Ajouter organization_settings.${column} pour le stockage persistant des logos.` });
        }
        return { ready: true, reason: null, steps };
    },
    async apply(connection, steps) {
        const definitions = { logo_mime_type: 'VARCHAR(30) NULL', logo_data: 'LONGBLOB NULL' };
        for (const step of steps) {
            if (step.action !== 'add_column' || step.table !== 'organization_settings' || !Object.hasOwn(definitions, step.column)) {
                throw new Error('Étape de stockage des logos invalide.');
            }
            await connection.execute(`ALTER TABLE \`organization_settings\` ADD COLUMN \`${step.column}\` ${definitions[step.column]}`);
        }
    }
},{
    id: '2026111301_tenant_backups',
    description: 'Conserver les sauvegardes restaurables des clients en base avec un suivi des sauvegardes quotidiennes.',
    definition: fs.readFileSync(path.join(__dirname, '../../database/schema.sql'), 'utf8').split(/;\s*(?:\r?\n|$)/).filter(value => /CREATE TABLE IF NOT EXISTS tenant_(backups|backup_status) \(/.test(value)).join(';\n'),
    async inspect(connection) {
        const [tables] = await connection.execute("SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('organizations','tenant_backups','tenant_backup_status')");
        if (!tables.some(table => table.TABLE_NAME === 'organizations' && table.ENGINE === 'InnoDB')) return { ready:false,reason:'La table organizations doit exister avec le moteur InnoDB.',steps:[] };
        const steps = [];
        const expected = {
            tenant_backups:{ id:'bigint unsigned',organization_id:'bigint unsigned',reason:"enum('daily','manual','before_reset','before_restore')",payload:'longblob',checksum:'char(64)',uncompressed_size:'bigint unsigned',row_count:'bigint unsigned',created_at:'timestamp',expires_at:'datetime' },
            tenant_backup_status:{ organization_id:'bigint unsigned',last_success_at:'datetime',last_attempt_at:'datetime',last_error:'varchar(1000)' }
        };
        for (const [name,columns] of Object.entries(expected)) {
            const existing = tables.find(table => table.TABLE_NAME === name);
            if (!existing) { steps.push({ action:'create_table',table:name,description:`Créer ${name}.` }); continue; }
            if (existing.ENGINE !== 'InnoDB') return { ready:false,reason:`La table ${name} doit utiliser InnoDB.`,steps:[] };
            const [metadata] = await connection.execute('SELECT COLUMN_NAME,COLUMN_TYPE,COLUMN_KEY,IS_NULLABLE,EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [name]);
            if (Object.entries(columns).some(([column,type]) => !metadata.some(row => row.COLUMN_NAME === column && String(row.COLUMN_TYPE).toLowerCase().replace(/\(\d+\)(?= unsigned)/g,'') === type))) return { ready:false,reason:`La table ${name} possède une définition incompatible.`,steps:[] };
            const primary = name === 'tenant_backups' ? 'id' : 'organization_id';
            if (metadata.filter(column => column.COLUMN_KEY === 'PRI').map(column => column.COLUMN_NAME).join(',') !== primary ||
                (name === 'tenant_backups' && !metadata.find(column => column.COLUMN_NAME === 'id').EXTRA?.includes('auto_increment'))) {
                return { ready:false,reason:`La clé primaire de ${name} est incompatible.`,steps:[] };
            }
            const nullable = name === 'tenant_backups' ? [] : ['last_success_at','last_attempt_at','last_error'];
            if (metadata.some(column => Object.hasOwn(columns,column.COLUMN_NAME) && column.IS_NULLABLE !== (nullable.includes(column.COLUMN_NAME) ? 'YES' : 'NO'))) return { ready:false,reason:`La nullabilité de ${name} est incompatible.`,steps:[] };
            const [foreignKeys] = await connection.execute("SELECT REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME='organization_id' AND REFERENCED_TABLE_NAME IS NOT NULL",[name]);
            if (foreignKeys.length !== 1 || foreignKeys[0].REFERENCED_TABLE_NAME !== 'organizations' || foreignKeys[0].REFERENCED_COLUMN_NAME !== 'id') return { ready:false,reason:`La référence d’établissement de ${name} est incompatible.`,steps:[] };
        }
        return { ready:true,reason:null,steps };
    },
    async apply(connection,steps) {
        const statements = this.definition.split(/;\s*(?:\r?\n|$)/);
        for (const step of steps) {
            const sql = statements.find(statement => statement.includes(`CREATE TABLE IF NOT EXISTS ${step.table} (`));
            if (!sql || step.action !== 'create_table') throw new Error('Étape de sauvegarde client invalide.');
            await connection.execute(sql);
        }
    }
},{
    id: '2026112701_http_monitoring',
    description: 'Ajouter le suivi HTTP limité aux métadonnées et ses agrégats quotidiens.',
    definition: fs.readFileSync(path.join(__dirname, '../../database/schema.sql'), 'utf8').split(/;\s*(?:\r?\n|$)/).filter(value => /CREATE TABLE IF NOT EXISTS platform_http_(batches|events|daily) \(/.test(value)).join(';\n'),
    async inspect(connection) {
        const names = ['platform_http_batches', 'platform_http_events', 'platform_http_daily'];
        const [tables] = await connection.execute("SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('platform_http_batches','platform_http_events','platform_http_daily')");
        const expected = {
            platform_http_batches: { batch_id: 'char(36)', created_at: 'datetime(3)' },
            platform_http_events: { id: 'bigint unsigned', organization_id: 'bigint unsigned', occurred_at: 'datetime(3)', method: 'varchar(10)', resource: 'varchar(32)', status: 'smallint unsigned', duration_ms: 'int unsigned' },
            platform_http_daily: { day: 'date', organization_id: 'bigint unsigned', requests: 'bigint unsigned', successes: 'bigint unsigned', client_errors: 'bigint unsigned', server_errors: 'bigint unsigned', other: 'bigint unsigned', duration_total_ms: 'bigint unsigned' }
        };
        const primary = { platform_http_batches: ['batch_id'], platform_http_events: ['id'], platform_http_daily: ['day', 'organization_id'] };
        const secondary = {
            platform_http_batches: { idx_http_batches_created: ['created_at'] },
            platform_http_events: { idx_http_events_date: ['occurred_at', 'id'], idx_http_events_org_date: ['organization_id', 'occurred_at', 'id'], idx_http_events_status_date: ['status', 'occurred_at'] },
            platform_http_daily: { idx_http_daily_org_day: ['organization_id', 'day'] }
        };
        const steps = [];
        for (const name of names) {
            const table = tables.find(item => item.TABLE_NAME === name);
            if (!table) { steps.push({ action: 'create_table', table: name, description: `Créer ${name}.` }); continue; }
            if (String(table.ENGINE).toLowerCase() !== 'innodb') return { ready: false, reason: `Le moteur de ${name} est incompatible.`, steps: [] };
            const [columns] = await connection.execute('SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [name]);
            if (columns.length !== Object.keys(expected[name]).length || columns.some(column =>
                expected[name][column.COLUMN_NAME] !== String(column.COLUMN_TYPE).toLowerCase().replace(/\(\d+\)(?= unsigned)/g, '') || column.IS_NULLABLE !== 'NO')) {
                return { ready: false, reason: `La structure de ${name} est incompatible.`, steps: [] };
            }
            if (name === 'platform_http_events' && !columns.find(column => column.COLUMN_NAME === 'id').EXTRA.includes('auto_increment')) {
                return { ready: false, reason: `La clé de ${name} est incompatible.`, steps: [] };
            }
            const [indexes] = await connection.execute("SELECT COLUMN_NAME,SEQ_IN_INDEX FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME='PRIMARY' ORDER BY SEQ_IN_INDEX", [name]);
            if (indexes.map(index => index.COLUMN_NAME).join(',') !== primary[name].join(',')) return { ready: false, reason: `La clé primaire de ${name} est incompatible.`, steps: [] };
            const [otherIndexes] = await connection.execute("SELECT INDEX_NAME,COLUMN_NAME,SEQ_IN_INDEX,NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME<>'PRIMARY' ORDER BY INDEX_NAME,SEQ_IN_INDEX", [name]);
            for (const [indexName, fields] of Object.entries(secondary[name])) {
                const index = otherIndexes.filter(row => row.INDEX_NAME === indexName);
                if (index.length !== fields.length || index.some((row, i) => row.COLUMN_NAME !== fields[i] || Number(row.NON_UNIQUE) !== 1)) return { ready: false, reason: `Un index de ${name} est absent ou incompatible.`, steps: [] };
            }
        }
        return { ready: true, reason: null, steps };
    },
    async apply(connection, steps) {
        const statements = this.definition.split(/;\s*(?:\r?\n|$)/);
        for (const step of steps) {
            if (step.action !== 'create_table' || !['platform_http_batches', 'platform_http_events', 'platform_http_daily'].includes(step.table)) throw Error('Étape de suivi HTTP invalide.');
            const sql = statements.find(statement => statement.includes(`CREATE TABLE IF NOT EXISTS ${step.table} (`));
            if (!sql) throw Error(`Définition ${step.table} introuvable.`);
            await connection.execute(sql);
        }
    }
},{
    id: '2026112702_sql_monitoring',
    description: 'Ajouter le suivi SQL limité aux métadonnées et ses agrégats quotidiens.',
    definition: fs.readFileSync(path.join(__dirname, '../../database/schema.sql'), 'utf8').split(/;\s*(?:\r?\n|$)/).filter(value => /CREATE TABLE IF NOT EXISTS platform_sql_(batches|events|daily) \(/.test(value)).join(';\n'),
    async inspect(connection) {
        const names = ['platform_sql_batches', 'platform_sql_events', 'platform_sql_daily'];
        const [tables] = await connection.execute("SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('platform_sql_batches','platform_sql_events','platform_sql_daily')");
        const expected = {
            platform_sql_batches: { batch_id: 'char(36)', created_at: 'datetime(3)' },
            platform_sql_events: { id: 'bigint unsigned', organization_id: 'bigint unsigned', occurred_at: 'datetime(3)', operation: 'varchar(12)', success: 'tinyint unsigned', error_code: 'varchar(40)', duration_ms: 'int unsigned' },
            platform_sql_daily: { day: 'date', organization_id: 'bigint unsigned', requests: 'bigint unsigned', successes: 'bigint unsigned', errors: 'bigint unsigned', duration_total_ms: 'bigint unsigned' }
        };
        const primary = { platform_sql_batches: ['batch_id'], platform_sql_events: ['id'], platform_sql_daily: ['day', 'organization_id'] };
        const secondary = {
            platform_sql_batches: { idx_sql_batches_created: ['created_at'] },
            platform_sql_events: { idx_sql_events_date: ['occurred_at', 'id'], idx_sql_events_org_date: ['organization_id', 'occurred_at', 'id'], idx_sql_events_success_date: ['success', 'occurred_at'] },
            platform_sql_daily: { idx_sql_daily_org_day: ['organization_id', 'day'] }
        };
        const steps = [];
        for (const name of names) {
            const table = tables.find(item => item.TABLE_NAME === name);
            if (!table) { steps.push({ action: 'create_table', table: name, description: `Créer ${name}.` }); continue; }
            if (String(table.ENGINE).toLowerCase() !== 'innodb') return { ready: false, reason: `Le moteur de ${name} est incompatible.`, steps: [] };
            const [columns] = await connection.execute('SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [name]);
            if (columns.length !== Object.keys(expected[name]).length || columns.some(column =>
                expected[name][column.COLUMN_NAME] !== String(column.COLUMN_TYPE).toLowerCase().replace(/\(\d+\)(?= unsigned)/g, '') || column.IS_NULLABLE !== 'NO')) {
                return { ready: false, reason: `La structure de ${name} est incompatible.`, steps: [] };
            }
            if (name === 'platform_sql_events' && !columns.find(column => column.COLUMN_NAME === 'id').EXTRA.includes('auto_increment')) {
                return { ready: false, reason: `La clé de ${name} est incompatible.`, steps: [] };
            }
            const [indexes] = await connection.execute("SELECT COLUMN_NAME,SEQ_IN_INDEX FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME='PRIMARY' ORDER BY SEQ_IN_INDEX", [name]);
            if (indexes.map(index => index.COLUMN_NAME).join(',') !== primary[name].join(',')) return { ready: false, reason: `La clé primaire de ${name} est incompatible.`, steps: [] };
            const [otherIndexes] = await connection.execute("SELECT INDEX_NAME,COLUMN_NAME,SEQ_IN_INDEX,NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME<>'PRIMARY' ORDER BY INDEX_NAME,SEQ_IN_INDEX", [name]);
            for (const [indexName, fields] of Object.entries(secondary[name])) {
                const index = otherIndexes.filter(row => row.INDEX_NAME === indexName);
                if (index.length !== fields.length || index.some((row, i) => row.COLUMN_NAME !== fields[i] || Number(row.NON_UNIQUE) !== 1)) return { ready: false, reason: `Un index de ${name} est absent ou incompatible.`, steps: [] };
            }
        }
        return { ready: true, reason: null, steps };
    },
    async apply(connection, steps) {
        const statements = this.definition.split(/;\s*(?:\r?\n|$)/);
        for (const step of steps) {
            if (step.action !== 'create_table' || !['platform_sql_batches', 'platform_sql_events', 'platform_sql_daily'].includes(step.table)) throw Error('Étape de suivi SQL invalide.');
            const sql = statements.find(statement => statement.includes(`CREATE TABLE IF NOT EXISTS ${step.table} (`));
            if (!sql) throw Error(`Définition ${step.table} introuvable.`);
            await connection.execute(sql);
        }
    }
},{
    id: '2026112703_user_session_monitoring',
    description: 'Ajouter le suivi des connexions utilisateur et ses agrégats quotidiens.',
    definition: fs.readFileSync(path.join(__dirname, '../../database/schema.sql'), 'utf8').split(/;\s*(?:\r?\n|$)/).filter(value => /CREATE TABLE IF NOT EXISTS platform_user_session(s|_daily) \(/.test(value)).join(';\n'),
    async inspect(connection) {
        const names = ['platform_user_sessions', 'platform_user_session_daily'];
        const [tables] = await connection.execute("SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('platform_user_sessions','platform_user_session_daily')");
        const expected = {
            platform_user_sessions: { session_id: 'char(36)', organization_id: 'bigint unsigned', user_id: 'bigint unsigned', started_at: 'datetime(3)', expires_at: 'datetime(3)', ended_at: 'datetime(3)' },
            platform_user_session_daily: { day: 'date', organization_id: 'bigint unsigned', logins: 'bigint unsigned', completed: 'bigint unsigned', duration_total_ms: 'bigint unsigned', last_login_at: 'datetime(3)' }
        };
        const primary = { platform_user_sessions: ['session_id'], platform_user_session_daily: ['day', 'organization_id'] };
        const secondary = {
            platform_user_sessions: { idx_user_sessions_expiry: ['ended_at', 'expires_at'], idx_user_sessions_start: ['started_at'], idx_user_sessions_org_start: ['organization_id', 'started_at'] },
            platform_user_session_daily: { idx_user_session_daily_org_day: ['organization_id', 'day'] }
        };
        const steps = [];
        for (const name of names) {
            const table = tables.find(item => item.TABLE_NAME === name);
            if (!table) { steps.push({ action: 'create_table', table: name, description: `Créer ${name}.` }); continue; }
            if (String(table.ENGINE).toLowerCase() !== 'innodb') return { ready: false, reason: `Le moteur de ${name} est incompatible.`, steps: [] };
            const [columns] = await connection.execute('SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [name]);
            if (columns.length !== Object.keys(expected[name]).length || columns.some(column =>
                expected[name][column.COLUMN_NAME] !== String(column.COLUMN_TYPE).toLowerCase().replace(/\(\d+\)(?= unsigned)/g, '') ||
                column.IS_NULLABLE !== (name === 'platform_user_sessions' && column.COLUMN_NAME === 'ended_at' ? 'YES' : 'NO'))) {
                return { ready: false, reason: `La structure de ${name} est incompatible.`, steps: [] };
            }
            const [indexes] = await connection.execute("SELECT COLUMN_NAME,SEQ_IN_INDEX FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME='PRIMARY' ORDER BY SEQ_IN_INDEX", [name]);
            if (indexes.map(index => index.COLUMN_NAME).join(',') !== primary[name].join(',')) return { ready: false, reason: `La clé primaire de ${name} est incompatible.`, steps: [] };
            const [otherIndexes] = await connection.execute("SELECT INDEX_NAME,COLUMN_NAME,SEQ_IN_INDEX,NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME<>'PRIMARY' ORDER BY INDEX_NAME,SEQ_IN_INDEX", [name]);
            for (const [indexName, fields] of Object.entries(secondary[name])) {
                const index = otherIndexes.filter(row => row.INDEX_NAME === indexName);
                if (index.length !== fields.length || index.some((row, i) => row.COLUMN_NAME !== fields[i] || Number(row.NON_UNIQUE) !== 1)) return { ready: false, reason: `Un index de ${name} est absent ou incompatible.`, steps: [] };
            }
        }
        return { ready: true, reason: null, steps };
    },
    async apply(connection, steps) {
        const statements = this.definition.split(/;\s*(?:\r?\n|$)/);
        for (const step of steps) {
            if (step.action !== 'create_table' || !['platform_user_sessions', 'platform_user_session_daily'].includes(step.table)) throw Error('Étape de suivi des sessions invalide.');
            const sql = statements.find(statement => statement.includes(`CREATE TABLE IF NOT EXISTS ${step.table} (`));
            if (!sql) throw Error(`Définition ${step.table} introuvable.`);
            await connection.execute(sql);
        }
    }
},{
    id: '2026120301_cash_expense_corrections',
    description: 'Ajouter la double validation des corrections de dépenses de caisse.',
    definition: fs.readFileSync(path.join(__dirname, '../../database/schema.sql'), 'utf8').split(/;\s*(?:\r?\n|$)/).find(value => value.includes('CREATE TABLE IF NOT EXISTS cash_expense_corrections (')),
    async inspect(connection) {
        const [parents] = await connection.execute("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('cash_movements','organizations','users')");
        if (new Set(parents.map(row => row.TABLE_NAME)).size !== 3) return { ready: false, reason: 'Les tables de caisse, établissements et utilisateurs doivent exister.', steps: [] };
        const [tables] = await connection.execute("SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='cash_expense_corrections'");
        if (!tables.length) return { ready: true, reason: null, steps: [{ action: 'create_table', description: 'Créer les corrections de dépenses.' }] };
        if (String(tables[0].ENGINE).toLowerCase() !== 'innodb') return { ready: false, reason: 'Le moteur de cash_expense_corrections est incompatible.', steps: [] };
        const [columns] = await connection.execute("SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='cash_expense_corrections'");
        const expected = { id:'bigint unsigned', organization_id:'bigint unsigned', movement_id:'bigint unsigned', requested_by:'bigint unsigned', old_amount:'decimal(14,2)', new_amount:'decimal(14,2)', reason:'varchar(500)', status:"enum('pending','approved','rejected')", validated_by:'bigint unsigned', validated_at:'timestamp', decision_note:'varchar(500)', created_at:'timestamp' };
        if (columns.length !== Object.keys(expected).length || columns.some(column => expected[column.COLUMN_NAME] !== String(column.COLUMN_TYPE).toLowerCase().replace(/\(\d+\)(?= unsigned)/g, '') || column.IS_NULLABLE !== (['validated_by','validated_at','decision_note'].includes(column.COLUMN_NAME) ? 'YES' : 'NO'))) return { ready: false, reason: 'La structure de cash_expense_corrections est incompatible.', steps: [] };
        if (!String(columns.find(column => column.COLUMN_NAME === 'id').EXTRA).includes('auto_increment') || columns.find(column => column.COLUMN_NAME === 'status').COLUMN_DEFAULT !== 'pending') return { ready: false, reason: 'La clé ou le statut par défaut des corrections est incompatible.', steps: [] };
        const [indexes] = await connection.execute("SELECT INDEX_NAME,COLUMN_NAME,SEQ_IN_INDEX,NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='cash_expense_corrections' ORDER BY INDEX_NAME,SEQ_IN_INDEX");
        const requiredIndexes = [['PRIMARY',['id'],0],['idx_cash_correction_movement',['movement_id','status'],1],['idx_cash_correction_tenant',['organization_id','status'],1]];
        if (requiredIndexes.some(([name,fields,unique]) => {
            const index = indexes.filter(row => row.INDEX_NAME === name);
            return index.length !== fields.length || index.some((row,i) => row.COLUMN_NAME !== fields[i] || Number(row.NON_UNIQUE) !== unique);
        })) return { ready: false, reason: 'Un index des corrections de dépenses est absent ou incompatible.', steps: [] };
        const [keys] = await connection.execute("SELECT COLUMN_NAME,REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='cash_expense_corrections' AND REFERENCED_TABLE_NAME IS NOT NULL");
        const required = [['organization_id','organizations'],['movement_id','cash_movements'],['requested_by','users'],['validated_by','users']];
        if (required.some(([column,table]) => !keys.some(key => key.COLUMN_NAME === column && key.REFERENCED_TABLE_NAME === table && key.REFERENCED_COLUMN_NAME === 'id'))) return { ready: false, reason: 'Une clé étrangère des corrections de dépenses est absente ou incompatible.', steps: [] };
        return { ready: true, reason: null, steps: [] };
    },
    async apply(connection, steps) {
        for (const step of steps) {
            if (step.action !== 'create_table') throw Error('Étape de correction de caisse invalide.');
            await connection.execute(this.definition);
        }
    }
},{
    id: '2026120302_sale_line_discounts',
    description: 'Enregistrer les réductions hors taxe par ligne de vente.',
    definition: 'Add sales_invoice_items.discount_amount DECIMAL(14,2) NOT NULL DEFAULT 0.',
    async inspect(connection) {
        const [tables] = await connection.execute("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='sales_invoice_items'");
        if (!tables.length) return { ready: false, reason: 'La table sales_invoice_items est absente.', steps: [] };
        const [columns] = await connection.execute("SELECT COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='sales_invoice_items' AND COLUMN_NAME='discount_amount'");
        if (columns.length && (String(columns[0].COLUMN_TYPE).toLowerCase() !== 'decimal(14,2)' || columns[0].IS_NULLABLE !== 'NO' || Number(columns[0].COLUMN_DEFAULT) !== 0 || columns[0].COLUMN_DEFAULT === null)) return { ready: false, reason: 'La colonne discount_amount possède une définition incompatible.', steps: [] };
        return { ready: true, reason: null, steps: columns.length ? [] : [{ action: 'add_column', description: 'Ajouter les réductions de ligne ; les anciennes ventes restent sans réduction.' }] };
    },
    async apply(connection, steps) {
        for (const step of steps) {
            if (step.action !== 'add_column') throw Error('Étape de réduction de vente invalide.');
            await connection.execute('ALTER TABLE sales_invoice_items ADD COLUMN discount_amount DECIMAL(14,2) NOT NULL DEFAULT 0');
        }
    }
}].map(migration => ({
    ...migration,
    checksum: crypto.createHash('sha256')
        .update(`${migration.id}\n${migration.description}\n${migration.definition}\n${migration.inspect.toString()}\n${migration.apply.toString()}`)
        .digest('hex')
}));

async function inspectMigration(migration, connection) {
    if (migration.id !== '2026120301_cash_expense_corrections') return migration.inspect(connection);
    // MariaDB reports string defaults as SQL literals; keep the applied migration's signature unchanged.
    const compatibleConnection = {
        async execute(sql, ...params) {
            const result = await connection.execute(sql, ...params);
            if (sql === "SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='cash_expense_corrections'") {
                return [result[0].map(column => column.COLUMN_NAME === 'status' && column.COLUMN_DEFAULT === "'pending'"
                    ? { ...column, COLUMN_DEFAULT: 'pending' } : column), ...result.slice(1)];
            }
            return result;
        }
    };
    return migration.inspect(compatibleConnection);
}

function backupError(message, statusCode = 503) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

async function ensureTrackingTables(connection) {
    await connection.execute(`CREATE TABLE IF NOT EXISTS database_migration_history (
        migration_id VARCHAR(120) NOT NULL PRIMARY KEY,
        checksum CHAR(64) NOT NULL,
        description VARCHAR(255) NOT NULL,
        applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        applied_by_staff_id BIGINT UNSIGNED NULL,
        backup_filename VARCHAR(255) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await connection.execute(`CREATE TABLE IF NOT EXISTS database_migration_runs (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        migration_id VARCHAR(120) NOT NULL,
        checksum CHAR(64) NOT NULL,
        status ENUM('running','succeeded','failed') NOT NULL,
        started_by_staff_id BIGINT UNSIGNED NOT NULL,
        backup_filename VARCHAR(255) NULL,
        error_message VARCHAR(1000) NULL,
        started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        completed_at TIMESTAMP NULL,
        KEY idx_database_migration_runs_migration(migration_id, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

async function recordBuiltInMigration(connection, migrationId) {
    const migration = migrations.find(item => item.id === migrationId);
    if (!migration) throw new Error(`Unknown built-in migration: ${migrationId}`);
    await ensureTrackingTables(connection);
    await connection.execute(
        `INSERT IGNORE INTO database_migration_history(migration_id,checksum,description)
         VALUES(?,?,?)`,
        [migration.id, migration.checksum, migration.description]
    );
}

async function verifyBuiltInMigrationSchema(connection, migrationId) {
    const migration = migrations.find(item => item.id === migrationId);
    if (!migration) throw new Error(`Unknown built-in migration: ${migrationId}`);
    const inspection = await inspectMigration(migration, connection);
    if (!inspection.ready || inspection.steps.length) {
        throw new Error(inspection.reason || `Le schéma ne correspond pas à la migration ${migrationId}.`);
    }
}

async function getStatus(connection = db) {
    await ensureTrackingTables(connection);
    const [history] = await connection.execute('SELECT migration_id,checksum,applied_at,backup_filename FROM database_migration_history');
    const [runs] = await connection.execute(
        `SELECT r.migration_id,r.status,r.backup_filename,r.error_message,r.started_at,r.completed_at,s.full_name
         FROM database_migration_runs r LEFT JOIN platform_staff s ON s.id=r.started_by_staff_id
         ORDER BY r.id DESC LIMIT 20`
    );
    const historyById = new Map(history.map(row => [row.migration_id, row]));
    const lastRunById = new Map();
    for (const run of runs) if (!lastRunById.has(run.migration_id)) lastRunById.set(run.migration_id, run);
    const items = [];
    for (const migration of migrations) {
        const record = historyById.get(migration.id);
        const inspection = await inspectMigration(migration, connection);
        const checksumMismatch = Boolean(record && record.checksum !== migration.checksum);
        const schemaDrift = Boolean(record && (!inspection.ready || inspection.steps.length));
        items.push({
            id: migration.id,
            description: migration.description,
            checksum: migration.checksum,
            status: checksumMismatch ? 'checksum_mismatch' : schemaDrift ? 'schema_drift' : record ? 'applied' : inspection.ready ? 'pending' : 'blocked',
            applied_at: record?.applied_at || null,
            backup_filename: record?.backup_filename || null,
            steps: inspection.steps,
            reason: checksumMismatch
                ? 'Le code de cette migration a changé après son application. Elle est bloquée pour préserver l’intégrité.'
                : schemaDrift ? inspection.reason || 'Le schéma ne correspond plus au résultat enregistré. Restaurez une sauvegarde et vérifiez la base avant toute nouvelle action.' : inspection.reason,
            last_run: lastRunById.get(migration.id) || null
        });
    }
    return { items, runs };
}

function backupFileName() {
    const databaseName = process.env.DB_NAME;
    if (!databaseName) throw new Error('La configuration DB_NAME est requise pour créer une sauvegarde.');
    const safeName = databaseName.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
    const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    return `redams-${safeName}-${timestamp}-${crypto.randomBytes(6).toString('hex')}.sql`;
}

async function createDatabaseBackup({ spawnProcess = spawn, targetDirectory = backupDirectory } = {}) {
    if (!process.env.DB_HOST || !process.env.DB_USER || !process.env.DB_NAME) {
        throw backupError('Configuration DB_HOST, DB_USER ou DB_NAME manquante; la sauvegarde est bloquée.');
    }
    try { await fs.promises.mkdir(targetDirectory, { recursive: true }); }
    catch (error) { throw backupError(`Impossible de préparer le dossier de sauvegarde; migration bloquée. ${error.message}`); }
    const filename = backupFileName();
    const filePath = path.join(targetDirectory, filename);
    const args = [
        `--host=${process.env.DB_HOST}`,
        `--port=${process.env.DB_PORT || '3306'}`,
        `--user=${process.env.DB_USER}`,
        '--single-transaction',
        '--routines',
        '--triggers',
        '--events',
        '--hex-blob',
        '--set-gtid-purged=OFF',
        '--no-tablespaces',
        '--quick',
        process.env.DB_NAME
    ];
    const dumpPath = process.env.MYSQLDUMP_PATH || 'mysqldump';
    const writeDump = async dumpArgs => {
        const child = spawnProcess(dumpPath, dumpArgs, {
            env: { ...process.env, MYSQL_PWD: process.env.DB_PASSWORD || '' },
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true
        });
        const output = fs.createWriteStream(filePath, { flags: 'wx' });
        let fileCreated = false;
        output.once('open', () => { fileCreated = true; });
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => { if (stderr.length < 4000) stderr += chunk.slice(0, 4000 - stderr.length); });
        try {
            const exit = new Promise((resolve, reject) => {
                child.once('error', reject);
                child.once('close', code => code === 0 ? resolve() : reject(new Error(stderr.trim() || `mysqldump exited with code ${code}`)));
            });
            await Promise.all([pipeline(child.stdout, output), exit]);
            const details = await fs.promises.stat(filePath);
            if (!details.size) throw new Error('mysqldump returned an empty backup.');
            return { filename, size: details.size, created_at: details.mtime.toISOString() };
        } catch (error) {
            if (fileCreated) {
                try { await fs.promises.rm(filePath); }
                catch (cleanupError) { throw backupError(`${error.message || error} La sauvegarde partielle n’a pas pu être supprimée: ${cleanupError.message}`, 500); }
            }
            throw error;
        }
    };
    try {
        try {
            return await writeDump(args);
        } catch (error) {
            if (!/unknown variable ['"]?set-gtid-purged=off/i.test(String(error.message || error))) throw error;
            return await writeDump(args.filter(argument => argument !== '--set-gtid-purged=OFF'));
        }
    } catch (error) {
        if (error.code === 'ENOENT') {
            throw backupError('mysqldump est introuvable. Installez les outils client MySQL ou configurez MYSQLDUMP_PATH; aucune migration n’a été appliquée.');
        }
        throw backupError(`Sauvegarde échouée; aucune migration n’a été appliquée. ${String(error.message || error).slice(0, 800)}`);
    }
}

async function listBackups() {
    let entries;
    try { entries = await fs.promises.readdir(backupDirectory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const files = [];
    for (const entry of entries) {
        if (!entry.isFile() || !/^redams-[A-Za-z0-9_-]+-\d{8}T\d{6}Z-[a-f0-9]{12}\.sql$/.test(entry.name)) continue;
        const stats = await fs.promises.stat(path.join(backupDirectory, entry.name));
        files.push({ filename: entry.name, size: stats.size, created_at: stats.mtime.toISOString() });
    }
    return files.sort((left, right) => right.created_at.localeCompare(left.created_at)).slice(0, 20);
}

function backupPath(filename) {
    if (typeof filename !== 'string' || !/^redams-[A-Za-z0-9_-]+-\d{8}T\d{6}Z-[a-f0-9]{12}\.sql$/.test(filename)) return null;
    return path.join(backupDirectory, filename);
}

async function runMigration({ migrationId, staffId, reviewed, connectionPool = db, backup = createDatabaseBackup }) {
    if (reviewed !== true) {
        const error = new Error('Confirmez explicitement la migration après avoir vérifié son aperçu.');
        error.statusCode = 400;
        throw error;
    }
    const migration = migrations.find(item => item.id === migrationId);
    if (!migration) {
        const error = new Error('Migration inconnue ou non fournie par cette version de l’application.');
        error.statusCode = 404;
        throw error;
    }
    const connection = await connectionPool.getConnection();
    let locked = false, runId = null, backupInfo = null, operationError = null;
    try {
        const [lockRows] = await connection.execute('SELECT GET_LOCK(?,0) AS acquired', [lockName]);
        if (Number(lockRows[0]?.acquired) !== 1) {
            const error = new Error('Une autre opération de mise à jour de la base est en cours.');
            error.statusCode = 409;
            throw error;
        }
        locked = true;
        await ensureTrackingTables(connection);
        const [history] = await connection.execute('SELECT checksum FROM database_migration_history WHERE migration_id=?', [migration.id]);
        if (history.length) {
            const error = new Error(history[0].checksum === migration.checksum ? 'Cette migration est déjà appliquée.' : 'La signature de cette migration diffère de celle enregistrée; application bloquée.');
            error.statusCode = 409;
            throw error;
        }
        const inspection = await inspectMigration(migration, connection);
        if (!inspection.ready) {
            const error = new Error(inspection.reason || 'Les vérifications préalables ont échoué.');
            error.statusCode = 409;
            throw error;
        }
        const [result] = await connection.execute(
            `INSERT INTO database_migration_runs(migration_id,checksum,status,started_by_staff_id)
             VALUES(?,?,'running',?)`,
            [migration.id, migration.checksum, staffId]
        );
        runId = result.insertId;
        backupInfo = await backup();
        await connection.execute('UPDATE database_migration_runs SET backup_filename=? WHERE id=?', [backupInfo.filename, runId]);
        await migration.apply(connection, inspection.steps);
        await connection.execute(
            `INSERT INTO database_migration_history(migration_id,checksum,description,applied_by_staff_id,backup_filename)
             VALUES(?,?,?,?,?)`,
            [migration.id, migration.checksum, migration.description, staffId, backupInfo.filename]
        );
        await connection.execute(
            `UPDATE database_migration_runs SET status='succeeded',completed_at=CURRENT_TIMESTAMP WHERE id=?`,
            [runId]
        );
        return { migration_id: migration.id, backup: backupInfo, message: 'Migration appliquée et journalisée.' };
    } catch (error) {
        operationError = error;
        if (runId) {
            try {
                await connection.execute(
                    `UPDATE database_migration_runs SET status='failed',backup_filename=?,error_message=?,completed_at=CURRENT_TIMESTAMP WHERE id=?`,
                    [backupInfo?.filename || null, String(error.message || error).slice(0, 1000), runId]
                );
            } catch (loggingError) {
                error.message = `${error.message || error} La journalisation de l’échec a aussi échoué: ${loggingError.message}`;
            }
        }
        throw error;
    } finally {
        if (locked) {
            try { await connection.execute('SELECT RELEASE_LOCK(?)', [lockName]); }
            catch (lockError) {
                if (operationError) operationError.message = `${operationError.message || operationError} Impossible de libérer le verrou MySQL: ${lockError.message}`;
                else {
                    connection.release();
                    throw lockError;
                }
            }
        }
        connection.release();
    }
}

module.exports = { getStatus, recordBuiltInMigration, verifyBuiltInMigrationSchema, runMigration, createDatabaseBackup, listBackups, backupPath };
