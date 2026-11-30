'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('pg');
const { requireValue, databaseUrl, github, schemaParity, summary, ParityError, classifyDatabaseError, connectionModes,
  assertParityUrlParameters, assertNativeSafeguards } = require('./common.cjs');

async function assertReadOnly(client) {
  await client.query('BEGIN READ ONLY');
  try {
    // Default read-only is a guardrail, not an authorization boundary. Also reject
    // ownership, privileged memberships, table writes and schema/database CREATE.
    const { rows } = await client.query(`
      SELECT current_setting('default_transaction_read_only') = 'on' AS readonly,
        current_setting('server_version_num')::int / 10000 AS postgres_major,
        EXISTS (SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'MEMBER')
          AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls))
        OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
          AND (pg_has_role(current_user, c.relowner, 'MEMBER') OR
            CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(current_user, c.oid, 'UPDATE,USAGE')
            ELSE has_table_privilege(current_user, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') END))
        OR has_schema_privilege(current_user, 'public', 'CREATE')
        OR has_database_privilege(current_user, current_database(), 'CREATE')
        AS unsafe
    `);
    if (!rows[0]?.readonly || rows[0]?.unsafe) {
      throw new ParityError('PRIVILEGE_ERROR', 'Configure a dedicated read-only role with no ownership, write grants or privileged memberships.', { reason: 'overprivileged' });
    }
    return { postgresMajor: Number.isInteger(rows[0].postgres_major) ? rows[0].postgres_major : undefined };
  } finally { await client.query('ROLLBACK'); }
}

// Fixed public text per category. Nothing from the database, Prisma or the
// environment is interpolated, so a failure cannot leak through the message.
const MESSAGES = {
  SCHEMA_MATCH: 'Production matches this exact PR schema. This does not certify a data backfill; use the approved migration workflow for that.',
  SCHEMA_DRIFT: 'Production differs from this exact PR schema. Review the difference privately with the read-only role (docs/PRODUCTION_MIGRATION_WORKFLOW.md); no schema details are published here.',
  CONFIGURATION_ERROR: 'A parity input is missing, invalid or names an unexpected endpoint, database or schema file. No comparison result exists.',
  CONNECTION_ERROR: 'The production endpoint could not be reached or closed the connection (network, TLS or availability). No comparison result exists.',
  AUTHENTICATION_ERROR: 'Production rejected the read-only credential. Rotate or re-enter the environment secret. No comparison result exists.',
  PRIVILEGE_ERROR: 'The role is either missing a documented read-only grant or holds more than read-only access. Fix the role; never broaden it to pass.',
  ENGINE_ERROR: 'The trusted Prisma tooling failed to run or to introspect production. This is a tooling failure, not evidence of drift.',
  TIMEOUT: 'The comparison exceeded its time limit. No comparison result exists.',
  STALE_COMMIT: 'The PR head changed during or before the check. Recheck the new head; an older result is never reused.',
  GITHUB_ERROR: 'A GitHub API request failed. No comparison result exists.',
  UNKNOWN_ERROR: 'The comparison failed for an unclassified reason. Inspect privately; no raw errors are published.',
};

function publicResult(error, context) {
  const parity = error instanceof ParityError ? error : null;
  return { category: parity ? parity.category : 'UNKNOWN_ERROR', ...(parity?.detail || {}), ...context };
}

async function checkPr(env = process.env) {
  const context = {};
  const gh = (route, options) => github(route, options).catch(() => {
    throw new ParityError('GITHUB_ERROR', 'GitHub request failed.');
  });
  let check;
  let result;
  let configurationFailure;
  let folder;
  try {
    const number = env.PR_NUMBER?.trim() || '';
    if (!/^[1-9]\d*$/.test(number)) throw new ParityError('CONFIGURATION_ERROR', 'Invalid PR number.', { reason: 'invalid-pr' });
    context.pr = Number(number);
    const pr = await gh(`pulls/${number}`);
    if (pr.state !== 'open' || pr.base.ref !== 'main') throw new ParityError('CONFIGURATION_ERROR', 'Use an open PR targeting main.', { reason: 'invalid-pr' });
    // Public repository: a fork's PR is never compared with production.
    if (pr.head.repo?.full_name !== env.GITHUB_REPOSITORY) throw new ParityError('CONFIGURATION_ERROR', 'Only same-repository PRs are compared with production.', { reason: 'invalid-pr' });
    const sha = pr.head.sha;
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new ParityError('CONFIGURATION_ERROR', 'Invalid PR commit.', { reason: 'invalid-pr' });
    context.sha = sha;
    if (env.EXPECTED_SHA && sha !== env.EXPECTED_SHA) throw new ParityError('STALE_COMMIT', 'The PR changed after apply; recheck the new head separately.', { reason: 'expected-head' });
    check = await gh('check-runs', { method: 'POST', body: {
      name: 'Production schema parity', head_sha: sha, status: 'in_progress',
      details_url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    } });

    // Publish only names from this fixed allowlist, never environment values or
    // raw errors. Collect every missing input before parsing a URL or connecting.
    const missing = ['PRODUCTION_READONLY_DATABASE_URL', 'NEON_PRODUCTION_HOST', 'NEON_DATABASE_NAME']
      .filter(name => !env[name]?.trim());
    if (missing.length) {
      configurationFailure = `Missing required configuration: ${missing.join(', ')}. Configure the Production read-only environment secret and repository Actions variables listed in docs/PRODUCTION_MIGRATION_WORKFLOW.md. No database connection was attempted.`;
      console.error(`::error::${configurationFailure}`);
      throw new ParityError('CONFIGURATION_ERROR', configurationFailure, { reason: 'missing-configuration' });
    }
    const database = requireValue(env, 'PRODUCTION_READONLY_DATABASE_URL');
    let parsed;
    try { parsed = databaseUrl(database, requireValue(env, 'NEON_PRODUCTION_HOST')); } catch (error) {
      throw new ParityError('CONFIGURATION_ERROR', error.message, { reason: 'endpoint' });
    }
    Object.assign(context, connectionModes(parsed));
    try { assertParityUrlParameters(parsed); } catch (error) {
      throw new ParityError('CONFIGURATION_ERROR', error.message, { reason: 'url-parameter' });
    }
    if (decodeURIComponent(parsed.pathname.slice(1)) !== requireValue(env, 'NEON_DATABASE_NAME')) {
      throw new ParityError('CONFIGURATION_ERROR', 'Unexpected production database.', { reason: 'database-name' });
    }
    const client = new Client({ connectionString: database, connectionTimeoutMillis: 15000, statement_timeout: 30000 });
    // Prisma's diff cannot see EXCLUDE/CHECK constraints or triggers; their
    // absence is drift too. Reported only once Prisma itself finds a match.
    let nativeDrift;
    try {
      await client.connect();
      Object.assign(context, await assertReadOnly(client));
      await assertNativeSafeguards(client).catch(error => {
        if (error instanceof ParityError && error.category === 'SCHEMA_DRIFT') nativeDrift = error; else throw error;
      });
    } catch (error) { throw classifyDatabaseError(error); } finally { await client.end().catch(() => {}); }

    // Only this DATA file is fetched from the immutable PR head. No PR checkout,
    // package manifest, dependency, npm hook, generator or application is executed.
    const file = await gh(`contents/prisma/schema.prisma?ref=${sha}`);
    if (file.type !== 'file' || file.encoding !== 'base64' || file.size > 1024 * 1024) {
      throw new ParityError('CONFIGURATION_ERROR', 'Unexpected schema file.', { reason: 'schema-file' });
    }
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'oiano-parity-'));
    const schema = path.join(folder, 'schema.prisma');
    fs.writeFileSync(schema, Buffer.from(file.content, 'base64'));
    schemaParity(path.resolve(__dirname, '../..'), schema, database, { verifyTls: true });
    if (nativeDrift) throw nativeDrift;
    // Never mark a replacement head green based on an older schema.
    if ((await gh(`pulls/${number}`)).head.sha !== sha) throw new ParityError('STALE_COMMIT', 'PR changed during the check; wait for the new run.', { reason: 'head-changed' });
    result = { category: 'SCHEMA_MATCH', ...context };
  } catch (error) {
    result = publicResult(error, context);
    throw error;
  } finally {
    if (folder) fs.rmSync(folder, { recursive: true, force: true });
    const passed = result?.category === 'SCHEMA_MATCH';
    const message = configurationFailure || MESSAGES[result?.category] || MESSAGES.UNKNOWN_ERROR;
    const record = JSON.stringify(result || { category: 'UNKNOWN_ERROR' });
    // One machine-readable line per run: category plus allowlisted codes only.
    console.log(`parity-result ${record}`);
    if (!passed) console.error(`::error title=Production schema parity::${result?.category || 'UNKNOWN_ERROR'}`);
    summary(`**Production schema parity: ${passed ? 'passed' : 'failed'}** for PR #${context.pr ?? '?'}, commit \`${context.sha ?? 'unknown'}\`.\n\n${message}\n\n\`\`\`json\n${record}\n\`\`\``);
    if (check) {
      await gh(`check-runs/${check.id}`, { method: 'PATCH', body: {
        status: 'completed', conclusion: passed ? 'success' : 'failure',
        output: { title: passed ? 'Production schema matches' : `Production schema not verified: ${result?.category || 'UNKNOWN_ERROR'}`,
          summary: message, text: `\`\`\`json\n${record}\n\`\`\`` },
      } });
    }
  }
}

if (require.main === module) checkPr().catch(() => {
  console.error('Production schema check failed. See the check summary and production workflow runbook.');
  process.exitCode = 1;
});
module.exports = { assertReadOnly, checkPr, MESSAGES };
