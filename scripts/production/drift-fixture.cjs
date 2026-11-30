'use strict';

// Disposable-database helpers for the repair migration
// 20261130120000_repair_unexecuted_migration_objects: deploy the migrations that
// precede it, reproduce the gap it repairs, and fingerprint structure and data.
// CLI: node scripts/production/drift-fixture.cjs <disposable test URL>
// leaves that database migrated up to, but not including, the repair, with the gap.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');

const root = path.resolve(__dirname, '../..');
const REPAIR = '20261130120000_repair_unexecuted_migration_objects';

function assertDisposable(url) {
  const parsed = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) throw new Error('Only disposable local databases may be used');
  if (!/(?:_|\/)test(?:_|$)/.test(parsed.pathname)) throw new Error('Database name must contain a standalone "test" segment');
}

function prisma(args, url, { cwd = root } = {}) {
  assertDisposable(url);
  return spawnSync(process.execPath, [path.join(root, 'node_modules/prisma/build/index.js'), ...args], {
    cwd, encoding: 'utf8', timeout: 300000,
    env: { PATH: process.env.PATH, Path: process.env.Path, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
      SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, DATABASE_URL: url, CI: 'true' },
  });
}

// Deploy every tracked migration, or every one before the repair.
function deploy(url, { withoutRepair = false } = {}) {
  if (!withoutRepair) return prisma(['migrate', 'deploy'], url);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'oiano-before-repair-'));
  try {
    fs.cpSync(path.join(root, 'prisma'), path.join(folder, 'prisma'), { recursive: true,
      filter: source => !source.includes(REPAIR) });
    return prisma(['migrate', 'deploy', '--schema', path.join(folder, 'prisma/schema.prisma')], url);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

async function withClient(url, fn) {
  assertDisposable(url);
  const client = new Client({ connectionString: url });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function applyDrift(url) {
  await withClient(url, client => client.query(fs.readFileSync(path.join(__dirname, 'fixtures/unexecuted-migration-drift.sql'), 'utf8')));
}

// Insert one synthetic row, filling required columns with placeholders. FK
// triggers are suspended for this session only; CHECK, UNIQUE and EXCLUDE
// constraints, and ordinary triggers re-enabled afterwards, still apply.
async function insertSynthetic(client, table, values = {}) {
  const { rows } = await client.query(`SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type, t.typtype,
      (SELECT e.enumlabel FROM pg_enum e WHERE e.enumtypid = a.atttypid ORDER BY e.enumsortorder LIMIT 1) AS first_label
    FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull
      AND NOT EXISTS (SELECT 1 FROM pg_attrdef d WHERE d.adrelid = a.attrelid AND d.adnum = a.attnum)`, [`"${table}"`]);
  const data = { ...values };
  for (const col of rows) {
    if (col.attname in data) continue;
    if (col.typtype === 'e') data[col.attname] = col.first_label;
    else if (/^(uuid)$/.test(col.type)) data[col.attname] = require('node:crypto').randomUUID();
    else if (/text|character/.test(col.type)) data[col.attname] = `synthetic-${require('node:crypto').randomUUID()}`;
    else if (/timestamp|date/.test(col.type)) data[col.attname] = new Date();
    else if (/numeric|integer|bigint|smallint|double|real/.test(col.type)) data[col.attname] = 1;
    else if (/json/.test(col.type)) data[col.attname] = '{}';
    else if (/boolean/.test(col.type)) data[col.attname] = false;
    else if (/\[\]$/.test(col.type)) data[col.attname] = [];
    else throw new Error(`No placeholder for ${table}.${col.attname} (${col.type})`);
  }
  const names = Object.keys(data);
  await client.query("SET session_replication_role = replica");
  let failure;
  try {
    await client.query(`INSERT INTO "${table}" (${names.map(n => `"${n}"`).join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(data));
  } catch (error) { failure = error; }
  // Inside an aborted transaction this reset fails too; the caller's ROLLBACK
  // restores the setting. Never let it hide the original error.
  await client.query("SET session_replication_role = origin").catch(() => {});
  if (failure) throw failure;
}

// Structure of the application schema: columns, constraints (NOT NULL rows that
// PostgreSQL 18 adds to pg_constraint excluded), indexes, triggers, functions.
async function structure(client) {
  const { rows } = await client.query(`
    SELECT 'column ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || ' notnull=' || a.attnotnull
      || ' default=' || coalesce(pg_get_expr(d.adbin, d.adrelid), '-') AS line
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND c.relname <> '_prisma_migrations'
    UNION ALL SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint
      WHERE connamespace = current_schema()::regnamespace AND contype <> 'n' AND conrelid <> 0 AND conrelid::regclass::text <> '_prisma_migrations'
    UNION ALL SELECT 'index ' || indexname || ' ' || indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'
    UNION ALL SELECT 'trigger ' || pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = current_schema()::regnamespace)
    UNION ALL SELECT 'function ' || proname FROM pg_proc WHERE pronamespace = current_schema()::regnamespace
      AND NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.objid = pg_proc.oid AND dep.deptype = 'e')
    ORDER BY 1`);
  return rows.map(row => row.line);
}

// Every financial value, identifier (as text) and reference, plus totals.
async function financialFingerprint(client) {
  const { rows } = await client.query(`SELECT
      (SELECT count(*) FROM financial_transactions)::int AS transactions,
      (SELECT count(*) FROM financial_ledger_entries)::int AS ledger_lines,
      (SELECT coalesce(sum(amount_usd), 0)::text FROM financial_ledger_entries WHERE direction = 'DEBIT') AS debits,
      (SELECT coalesce(sum(amount_usd), 0)::text FROM financial_ledger_entries WHERE direction = 'CREDIT') AS credits,
      (SELECT md5(coalesce(string_agg(concat_ws('|', id::text, source_type, source_id, currency, status, description, metadata::text, occurred_at::text), ',' ORDER BY id::text), '')) FROM financial_transactions) AS transactions_md5,
      (SELECT md5(coalesce(string_agg(concat_ws('|', id::text, transaction_id::text, account_code, direction, amount_usd::text, owner_type, owner_id), ',' ORDER BY id::text), '')) FROM financial_ledger_entries) AS ledger_md5,
      (SELECT count(*) FROM financial_ledger_entries l JOIN financial_transactions t ON t.id::text = l.transaction_id::text)::int AS linked_lines,
      (SELECT count(*) FROM session_completion_requests)::int AS completion_requests,
      (SELECT md5(coalesce(string_agg(concat_ws('|', id::text, booking_id, idempotency_key), ',' ORDER BY id::text), '')) FROM session_completion_requests) AS completion_md5`);
  return rows[0];
}

async function history(client) {
  const { rows } = await client.query(`SELECT migration_name, applied_steps_count, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back
    FROM _prisma_migrations ORDER BY started_at, migration_name`);
  return rows;
}

if (require.main === module) {
  const url = process.argv[2];
  const result = deploy(url, { withoutRepair: true });
  if (result.status !== 0) { console.error(result.stdout, result.stderr); process.exit(1); }
  applyDrift(url).then(() => console.log('Migrated up to the repair and reproduced the gap it repairs.'),
    error => { console.error(error.message); process.exit(1); });
}

module.exports = { REPAIR, deploy, prisma, withClient, applyDrift, insertSynthetic, structure, financialFingerprint, history, assertDisposable };
