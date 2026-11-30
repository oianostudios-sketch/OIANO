'use strict';

// Acceptance tests for 20261130120000_repair_unexecuted_migration_objects, run
// through the real `prisma migrate deploy` on disposable databases. CI runs this
// on PostgreSQL 16 and 18. Needs INTEGRATION_DATABASE_URL with CREATE DATABASE.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { REPAIR, deploy, prisma, withClient, applyDrift, insertSynthetic, structure, financialFingerprint, history, assertDisposable } = require('./drift-fixture.cjs');
const { rawSchemaDiff, classifyPrisma, assertNativeSafeguards } = require('./common.cjs');

const root = path.resolve(__dirname, '../..');
const admin = new URL(process.env.INTEGRATION_DATABASE_URL || 'invalid:');
assertDisposable(admin.href);
const tag = `${process.pid}`;
const nameFor = label => `oiano_recon_${label}_${tag}_test`;
const urlFor = name => { const url = new URL(admin.href); url.pathname = `/${name}`; return url.href; };
const created = [];

async function adminQuery(sql) {
  const client = new Client({ connectionString: admin.href });
  await client.connect();
  try { return await client.query(sql); } finally { await client.end(); }
}
async function clone(label, template) {
  const name = nameFor(label);
  await adminQuery(`CREATE DATABASE "${name}" TEMPLATE "${template}"`);
  created.push(name);
  return urlFor(name);
}
const lowerUuid = () => randomUUID().toLowerCase();
const deployed = (result, message) => assert.equal(result.status, 0, `${message}\n${result.stdout}\n${result.stderr}`);
const refused = (result, pattern) => {
  assert.notEqual(result.status, 0, `migration should have been refused\n${result.stdout}`);
  assert.match(`${result.stdout}\n${result.stderr}`, pattern);
};
// A refused repair must leave a consistent history: one failed row, which the
// operator marks rolled back before any retry (prisma migrate resolve).
async function assertRefusedCleanly(url, before) {
  await withClient(url, async client => {
    assert.deepEqual(await structure(client), before.structure, 'a refused repair must change no structure');
    assert.deepEqual(await financialFingerprint(client), before.money, 'a refused repair must change no financial data');
    const repair = (await history(client)).filter(row => row.migration_name === REPAIR);
    assert.deepEqual(repair.map(row => [row.finished, row.applied_steps_count]), [[false, 0]]);
  });
  deployed(prisma(['migrate', 'resolve', '--rolled-back', REPAIR], url), 'resolve --rolled-back');
  await withClient(url, async client => {
    assert.ok((await history(client)).filter(row => row.migration_name === REPAIR).every(row => row.rolled_back));
  });
}
const snapshot = url => withClient(url, async client => ({ structure: await structure(client), money: await financialFingerprint(client) }));

let healthy, drifted, healthyStructure;

test.before(async () => {
  healthy = nameFor('healthy_tpl');
  drifted = nameFor('drift_tpl');
  await adminQuery(`CREATE DATABASE "${healthy}"`); created.push(healthy);
  deployed(deploy(urlFor(healthy), { withoutRepair: true }), 'deploy before repair');
  healthyStructure = await withClient(urlFor(healthy), structure);
  await adminQuery(`CREATE DATABASE "${drifted}" TEMPLATE "${healthy}"`); created.push(drifted);
  await applyDrift(urlFor(drifted));
  // Synthetic financial history in the drifted shape: canonical text ids,
  // a balanced transaction, JSON metadata naming the transaction id.
  await withClient(urlFor(drifted), async client => {
    for (let n = 0; n < 3; n++) {
      const transaction = lowerUuid();
      await client.query(`INSERT INTO financial_transactions (id, source_type, source_id, description, currency, metadata, status, occurred_at)
        VALUES ($1, 'BOOKING_PAYMENT', $2, 'synthetic', 'USD', $3, 'POSTED', now())`, [transaction, `synthetic-${n}`, JSON.stringify({ ledger_transaction_id: transaction })]);
      await client.query(`INSERT INTO financial_ledger_entries (id, transaction_id, account_code, direction, amount_usd, owner_type, owner_id)
        VALUES ($1, $3, 'CASH_CLEARING', 'DEBIT', 125.50, 'ARTIST', 'synthetic-artist'), ($2, $3, 'STUDIO_PAYABLE', 'CREDIT', 125.50, 'STUDIO', 'synthetic-studio')`,
      [lowerUuid(), lowerUuid(), transaction]);
      await insertSynthetic(client, 'session_completion_requests', { id: lowerUuid(), idempotency_key: `synthetic-key-${n}` });
    }
  });
});

test.after(async () => {
  for (const name of created.reverse()) await adminQuery(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
});

test('1. on a database built from the migrations the repair changes nothing', async () => {
  const url = await clone('fresh', healthy);
  deployed(deploy(url), 'deploy repair');
  await withClient(url, async client => {
    assert.deepEqual(await structure(client), healthyStructure);
    const rows = await history(client);
    assert.equal(rows.length, 22);
    assert.ok(rows.every(row => row.finished && !row.rolled_back));
    await assert.doesNotReject(() => assertNativeSafeguards(client));
  });
  assert.equal(classifyPrisma(rawSchemaDiff(root, path.join(root, 'prisma/schema.prisma'), url)).category, 'SCHEMA_MATCH');
});

test('2-3. the reproduced gap is repaired and every financial value and reference is kept', async () => {
  const url = await clone('repair', drifted);
  const before = await withClient(url, async client => {
    await assert.rejects(() => assertNativeSafeguards(client), /bookings_room_time_no_overlap/);
    return financialFingerprint(client);
  });
  assert.equal(before.transactions, 3);
  assert.equal(before.completion_requests, 3);
  assert.equal(classifyPrisma(rawSchemaDiff(root, path.join(root, 'prisma/schema.prisma'), url)).category, 'SCHEMA_DRIFT');
  deployed(deploy(url), 'deploy repair on the gap');
  await withClient(url, async client => {
    assert.deepEqual(await structure(client), healthyStructure, 'repaired structure equals a database built from the migrations');
    assert.deepEqual(await financialFingerprint(client), before, 'identifiers (as text), values, metadata and links unchanged');
    assert.equal(before.debits, before.credits);
    await assert.doesNotReject(() => assertNativeSafeguards(client));
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM financial_transactions WHERE metadata->>'ledger_transaction_id' = id::text`);
    assert.equal(rows[0].n, 3, 'external references stored as text still match');
  });
  assert.equal(classifyPrisma(rawSchemaDiff(root, path.join(root, 'prisma/schema.prisma'), url)).category, 'SCHEMA_MATCH');
  deployed(deploy(url), 'second deploy is a no-op');
});

test('4, 7. new postings, idempotency keys and the restored safeguards behave correctly', async () => {
  const url = await clone('behaviour', drifted);
  deployed(deploy(url), 'deploy repair');
  await withClient(url, async client => {
    const { rows: [posted] } = await client.query(`INSERT INTO financial_transactions (source_type, source_id, description) VALUES ('BOOKING_PAYMENT', 'new-1', 'x') RETURNING id::text`);
    assert.match(posted.id, /^[0-9a-f-]{36}$/, 'database generates the identifier');
    await client.query(`INSERT INTO financial_ledger_entries (transaction_id, account_code, direction, amount_usd, owner_type, owner_id) VALUES ($1, 'CASH_CLEARING', 'DEBIT', 5, 'ARTIST', 'a')`, [posted.id]);
    await assert.rejects(() => client.query(`INSERT INTO financial_transactions (source_type, source_id, description) VALUES ('BOOKING_PAYMENT', 'new-1', 'retry')`), { code: '23505' }, 'a retried posting cannot duplicate');
    for (const [direction, amount] of [['SIDEWAYS', 5], ['DEBIT', 0], ['CREDIT', -1]]) {
      await assert.rejects(() => client.query(`INSERT INTO financial_ledger_entries (transaction_id, account_code, direction, amount_usd, owner_type, owner_id) VALUES ($1, 'X', $2, $3, 'A', 'a')`, [posted.id, direction, amount]), { code: '23514' });
    }
    await assert.rejects(() => client.query(`INSERT INTO financial_ledger_entries (transaction_id, account_code, direction, amount_usd, owner_type, owner_id) VALUES ($1, 'X', 'DEBIT', 1, 'A', 'a')`, [lowerUuid()]), { code: '23503' }, 'ledger lines need a real transaction');
    await assert.rejects(() => insertSynthetic(client, 'studio_policies', { status: 'UNKNOWN' }), { code: '23514' });
    await assert.rejects(() => insertSynthetic(client, 'studio_policies', { enforcement: 'SOMETIMES' }), { code: '23514' });
    await assert.rejects(() => insertSynthetic(client, 'policy_exceptions', { status: 'MAYBE' }), { code: '23514' });
    await insertSynthetic(client, 'studio_policies', { status: 'DRAFT', enforcement: 'ADVISORY' });
    const { rows: [policy] } = await client.query('SELECT id FROM studio_policies LIMIT 1');
    assert.match(policy.id, /^[0-9a-f-]{36}$/, 'policy identifiers are generated by the database');
    await insertSynthetic(client, 'admin_audit_logs', { action: 'SYNTHETIC' });
    await assert.rejects(() => client.query("UPDATE admin_audit_logs SET action = 'EDITED'"), /immutable/);
    await assert.rejects(() => client.query('DELETE FROM admin_audit_logs'), /immutable/);
    await assert.rejects(() => insertSynthetic(client, 'studio_staff', { capabilities: null }), { code: '23502' });
    // The parity checker notices a neutralised safeguard, not only a missing one.
    await client.query('ALTER TABLE admin_audit_logs DISABLE TRIGGER admin_audit_logs_no_delete');
    await assert.rejects(() => assertNativeSafeguards(client), /admin_audit_logs_no_delete/);
    await client.query('ALTER TABLE admin_audit_logs ENABLE TRIGGER admin_audit_logs_no_delete');
    await client.query(`CREATE OR REPLACE FUNCTION prevent_admin_audit_log_mutation() RETURNS trigger AS 'BEGIN RETURN NEW; END;' LANGUAGE plpgsql`);
    await assert.rejects(() => assertNativeSafeguards(client), /prevent_admin_audit_log_mutation/);
  });
});

test('6. overlapping active bookings in one room cannot both commit, even concurrently', async () => {
  const url = await clone('bookings', drifted);
  deployed(deploy(url), 'deploy repair');
  const room = `room-${tag}`;
  const at = hour => new Date(Date.UTC(2030, 0, 1, hour));
  const first = new Client({ connectionString: url });
  const second = new Client({ connectionString: url });
  await first.connect(); await second.connect();
  try {
    await withClient(url, async client => {
      await insertSynthetic(client, 'bookings', { room_id: room, starts_at: at(8), ends_at: at(10), status: 'CONFIRMED' });
      await insertSynthetic(client, 'bookings', { room_id: room, starts_at: at(10), ends_at: at(11), status: 'CONFIRMED' }); // adjacent: allowed
      await insertSynthetic(client, 'bookings', { room_id: room, starts_at: at(9), ends_at: at(10), status: 'CANCELLED' }); // cancelled: allowed
      await insertSynthetic(client, 'bookings', { room_id: `${room}-other`, starts_at: at(8), ends_at: at(10), status: 'CONFIRMED' }); // other room: allowed
      await assert.rejects(() => insertSynthetic(client, 'bookings', { room_id: room, starts_at: at(9), ends_at: at(11), status: 'PENDING' }), { code: '23P01' });
    });
    await first.query('BEGIN'); await second.query('BEGIN');
    await insertSynthetic(first, 'bookings', { room_id: room, starts_at: at(14), ends_at: at(16), status: 'PENDING' });
    let settled = false;
    const racing = insertSynthetic(second, 'bookings', { room_id: room, starts_at: at(15), ends_at: at(17), status: 'PENDING' }).finally(() => { settled = true; });
    racing.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(settled, false, 'the second booking waits for the first transaction, so both were truly concurrent');
    await first.query('COMMIT');
    await assert.rejects(racing, { code: '23P01' }, 'the second of two concurrent overlapping bookings is refused');
    await second.query('ROLLBACK');
  } finally { await first.end(); await second.end(); }
});

test('5. identifiers that would change on conversion are refused, leaving everything unchanged', async () => {
  for (const [label, sql, value] of [
    ['upper', `UPDATE financial_transactions SET id = $1 WHERE source_id = 'synthetic-0'`, randomUUID().toUpperCase()],
    ['notuuid', `UPDATE financial_transactions SET id = $1 WHERE source_id = 'synthetic-0'`, 'txn_0001'],
    ['ledger', `UPDATE financial_ledger_entries SET id = $1 WHERE id = (SELECT min(id) FROM financial_ledger_entries)`, randomUUID().toUpperCase()],
    ['session', `UPDATE session_completion_requests SET id = $1 WHERE idempotency_key = 'synthetic-key-0'`, 'request-1'],
  ]) {
    const url = await clone(`unsafe_${label}`, drifted);
    await withClient(url, client => client.query(sql, [value]));
    const before = await snapshot(url);
    refused(deploy(url), /not canonical lowercase UUIDs/);
    await assertRefusedCleanly(url, before);
  }
});

test('8. a same-named object with another definition, or data that breaks a safeguard, is refused', async () => {
  const wrong = await clone('wrongdef', drifted);
  await withClient(wrong, client => client.query(`ALTER TABLE financial_ledger_entries ADD CONSTRAINT financial_ledger_entries_amount_check CHECK (amount_usd >= 0)`));
  let before = await snapshot(wrong);
  refused(deploy(wrong), /postcondition failed: constraint financial_ledger_entries_amount_check/);
  await assertRefusedCleanly(wrong, before);

  const invalid = await clone('baddata', drifted);
  await withClient(invalid, client => client.query(`INSERT INTO financial_ledger_entries (id, transaction_id, account_code, direction, amount_usd, owner_type, owner_id)
    SELECT $1, id, 'X', 'DEBIT', 0, 'A', 'a' FROM financial_transactions LIMIT 1`, [lowerUuid()]));
  before = await snapshot(invalid);
  refused(deploy(invalid), /repair refused: ledger entries with a non-positive amount/);
  await assertRefusedCleanly(invalid, before);

  for (const [label, prepare, pattern] of [
    ['overlap', async client => {
      for (const hours of [[8, 10], [9, 11]]) await insertSynthetic(client, 'bookings', { room_id: 'room-overlap', status: 'CONFIRMED',
        starts_at: new Date(Date.UTC(2030, 1, 1, hours[0])), ends_at: new Date(Date.UTC(2030, 1, 1, hours[1])) });
    }, /repair refused: active bookings overlap in the same room/],
    ['nullcaps', client => insertSynthetic(client, 'studio_staff', { capabilities: null }), /repair refused: studio_staff rows have NULL capabilities/],
    ['default', client => client.query(`ALTER TABLE studio_policies ALTER COLUMN id SET DEFAULT 'fixed-id'`), /repair refused: studio_policies.id already has a different default/],
  ]) {
    const url = await clone(`refuse_${label}`, drifted);
    await withClient(url, prepare);
    const state = await snapshot(url);
    const result = deploy(url);
    refused(result, pattern);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /room-overlap|DETAIL/, 'refusals name no row');
    await assertRefusedCleanly(url, state);
  }
});

test('9-10. a lock wait times out without partial changes; after resolve, a retry succeeds and history is consistent', async () => {
  const url = await clone('lock', drifted);
  const before = await snapshot(url);
  const holder = new Client({ connectionString: url });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE financial_transactions IN ACCESS SHARE MODE');
    const started = Date.now();
    refused(deploy(url), /lock timeout/);
    assert.ok(Date.now() - started < 60000, 'the lock wait is bounded');
  } finally { await holder.query('ROLLBACK').catch(() => {}); await holder.end(); }
  await assertRefusedCleanly(url, before);
  deployed(deploy(url), 'retry after the lock is released');
  await withClient(url, async client => {
    assert.deepEqual(await structure(client), healthyStructure);
    assert.deepEqual(await financialFingerprint(client), before.money);
    const repair = (await history(client)).filter(row => row.migration_name === REPAIR);
    assert.deepEqual(repair.map(row => [row.finished, row.rolled_back]), [[false, true], [true, false]]);
  });
});
