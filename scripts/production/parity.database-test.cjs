'use strict';

// Runs the trusted parity checker against a disposable PostgreSQL that has every
// tracked migration applied, as the read-only role exactly as the runbook creates
// it. CI runs this on PostgreSQL 16 and on production's major version, so a
// Prisma/PostgreSQL incompatibility shows up here, never first in production.

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('pg');
const { assertReadOnly } = require('./check-pr.cjs');
const { schemaParity, rawSchemaDiff, ParityError, classifyDatabaseError } = require('./common.cjs');

const root = path.resolve(__dirname, '../..');
const schemaFile = path.join(root, 'prisma/schema.prisma');

function adminUrl() {
  const url = new URL(process.env.INTEGRATION_DATABASE_URL || 'invalid:');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'Only disposable local databases may be tested');
  assert.match(url.pathname, /(?:_|\/)test(?:_|$)/);
  return url;
}

const category = expected => error => {
  assert.ok(error instanceof ParityError, `expected ParityError, got ${error?.stack || error}`);
  assert.equal(error.category, expected);
  return true;
};

test('the runbook read-only role verifies the fully migrated schema, and each failure is classified', { timeout: 600000 }, async () => {
  const url = adminUrl();
  const database = decodeURIComponent(url.pathname.slice(1));
  const admin = new Client({ connectionString: url.href });
  const role = `oiano_parity_reader_${process.pid}`;
  const unconnectable = `oiano_parity_noconnect_${process.pid}`;
  const password = randomBytes(24).toString('hex');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'oiano-parity-db-test-'));
  const created = [];
  let connectRevoked = false;
  await admin.connect();
  try {
    const migrated = await admin.query("SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS ok");
    assert.ok(migrated.rows[0].ok, 'Apply the tracked migrations (prisma migrate deploy) to this database first');

    // The runbook's statements, verbatim apart from names and the password.
    await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
    created.push(role);
    await admin.query(`GRANT CONNECT ON DATABASE "${database}" TO "${role}"`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
    await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${role}"`);
    await admin.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO "${role}"`);
    await admin.query(`ALTER ROLE "${role}" SET default_transaction_read_only = on`);
    await admin.query(`ALTER ROLE "${role}" SET statement_timeout = '30s'`);
    await admin.query(`ALTER ROLE "${role}" SET lock_timeout = '5s'`);
    await admin.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');

    const readerUrl = new URL(url.href);
    readerUrl.username = role;
    readerUrl.password = password;
    const reader = new Client({ connectionString: readerUrl.href });
    await reader.connect();
    let postgresMajor;
    try { ({ postgresMajor } = await assertReadOnly(reader)); } finally { await reader.end(); }
    console.log(`PostgreSQL major version under test: ${postgresMajor}`);
    assert.ok(postgresMajor >= 16);

    // Match. On a disposable database the raw Prisma output is safe to show,
    // and it is the evidence needed if a new PostgreSQL major breaks introspection.
    const raw = rawSchemaDiff(root, schemaFile, readerUrl.href);
    assert.equal(raw.status, 0, `Prisma could not verify a matching schema on PostgreSQL ${postgresMajor} `
      + `(status ${raw.status}, signal ${raw.signal}, error ${raw.error?.code}).\nstdout:\n${raw.stdout}\nstderr:\n${raw.stderr}`);
    assert.equal(schemaParity(root, schemaFile, readerUrl.href).category, 'SCHEMA_MATCH');

    // Deliberate mismatch: the PR schema declares a table production lacks.
    const drifted = path.join(folder, 'drifted.prisma');
    fs.writeFileSync(drifted, `${fs.readFileSync(schemaFile, 'utf8')}\nmodel OianoParityProbe {\n  id Int @id\n}\n`);
    assert.throws(() => schemaParity(root, drifted, readerUrl.href), category('SCHEMA_DRIFT'));

    // Invalid credential. A developer cluster with `trust` auth accepts any
    // password, so this one assertion needs password auth (CI's service has it).
    const wrong = new URL(readerUrl.href); wrong.password = 'not-the-password';
    const badLogin = new Client({ connectionString: wrong.href });
    const loginError = await badLogin.connect().then(() => null, error => error);
    await badLogin.end().catch(() => {});
    if (loginError || process.env.CI) {
      assert.equal(classifyDatabaseError(loginError).category, 'AUTHENTICATION_ERROR');
      assert.throws(() => schemaParity(root, schemaFile, wrong.href), category('AUTHENTICATION_ERROR'));
    } else console.log('SKIPPED invalid-credential assertion: this server accepts any password (trust auth).');

    // A database that does not exist on the endpoint.
    const missing = new URL(readerUrl.href); missing.pathname = `/oiano_parity_missing_${process.pid}_test`;
    assert.throws(() => schemaParity(root, schemaFile, missing.href), category('CONFIGURATION_ERROR'));

    // Unavailable database: nothing listens on port 1.
    const down = new URL(readerUrl.href); down.port = '1';
    assert.throws(() => schemaParity(root, schemaFile, down.href, { timeout: 60000 }), category('CONNECTION_ERROR'));

    // Insufficient privilege: a login role without CONNECT.
    await admin.query(`CREATE ROLE "${unconnectable}" LOGIN PASSWORD '${password}'`);
    created.push(unconnectable);
    await admin.query(`REVOKE CONNECT ON DATABASE "${database}" FROM PUBLIC`);
    connectRevoked = true;
    const denied = new URL(readerUrl.href); denied.username = unconnectable;
    assert.throws(() => schemaParity(root, schemaFile, denied.href), category('PRIVILEGE_ERROR'));
    const deniedClient = new Client({ connectionString: denied.href });
    await assert.rejects(() => deniedClient.connect(), error => classifyDatabaseError(error).category === 'PRIVILEGE_ERROR');
    await deniedClient.end().catch(() => {});

    // Time limit: the comparison is killed and reported as a timeout, not drift.
    assert.throws(() => schemaParity(root, schemaFile, readerUrl.href, { timeout: 1 }), category('TIMEOUT'));
  } finally {
    try {
      if (connectRevoked) await admin.query(`GRANT CONNECT ON DATABASE "${database}" TO PUBLIC`);
      for (const name of created) {
        await admin.query(`DROP OWNED BY "${name}"`);
        await admin.query(`DROP ROLE "${name}"`);
      }
    } finally {
      await admin.end();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }
});
