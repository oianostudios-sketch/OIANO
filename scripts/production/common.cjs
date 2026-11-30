'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

function requireValue(env, name) {
  if (!env[name]?.trim()) throw new Error(`Configure ${name} before running this workflow.`);
  return env[name].trim();
}

function databaseUrl(value, expectedHost) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid database URL.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.pathname.slice(1)) {
    throw new Error('Invalid database URL.');
  }
  if (expectedHost && (url.hostname !== expectedHost || url.hostname.includes('-pooler.'))) {
    throw new Error('Database host must be the configured direct production endpoint.');
  }
  if (expectedHost && url.searchParams.get('sslmode') !== 'require') {
    throw new Error('The production connection must use sslmode=require.');
  }
  return url;
}

// The hostname check above is only meaningful if no query parameter can move or
// weaken the connection: libpq-style `host`/`hostaddr`, Prisma's `sslaccept`,
// `sslcert`, `schema`, `options` and the like are all refused for the parity URL.
const PARITY_URL_PARAMETERS = Object.freeze(['sslmode', 'channel_binding', 'connect_timeout', 'application_name']);
function assertParityUrlParameters(url) {
  for (const name of url.searchParams.keys()) {
    if (!PARITY_URL_PARAMETERS.includes(name)) throw new Error('The read-only URL may only carry sslmode, channel_binding, connect_timeout and application_name.');
  }
  if (url.searchParams.getAll('sslmode').length !== 1) throw new Error('The production connection must use exactly one sslmode=require.');
}

// Prisma's `sslmode=require` encrypts but accepts ANY certificate
// (sslaccept=accept_invalid_certs is its default). node-postgres verifies. The
// comparison decides the result, so it must verify the server too, or an
// interceptor could serve a schema that matches the PR.
function withVerifiedTls(database) {
  const url = new URL(database);
  url.searchParams.set('sslaccept', 'strict');
  return url.href;
}

// Connection modes that change how each driver authenticates. Only these
// enumerated values are ever published; anything else becomes "other".
function connectionModes(url) {
  const pick = (name, allowed) => {
    const value = url.searchParams.get(name);
    return value === null ? 'unset' : allowed.includes(value) ? value : 'other';
  };
  return { sslmode: pick('sslmode', ['disable', 'prefer', 'require', 'verify-ca', 'verify-full', 'no-verify']),
    channelBinding: pick('channel_binding', ['disable', 'prefer', 'require']) };
}

function childEnv(database) {
  // No GitHub token, Neon API key, service credentials or dotenv override reaches a child.
  const env = { NODE_ENV: 'test', DATABASE_URL: database, STRIPE_ENABLED: 'false', OIANO_AI_ENABLED: 'false', CI: 'true' };
  for (const key of ['PATH', 'Path', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function quietRun(label, args, { cwd, database, timeout = 600000 } = {}) {
  // Backfill errors can contain real names/IDs. Never publish raw child output or
  // upload it as an artifact in this public repository, even when a command fails.
  console.log(`${label}: starting.`);
  const result = spawnSync(process.execPath, args, {
    cwd, env: childEnv(database), encoding: 'utf8', timeout,
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${label} failed${result.status === 2 ? ' (schema differs)' : ''}; inspect privately before retrying.`);
  }
  console.log(`${label}: passed.`);
}

// Every parity outcome is exactly one of these. Only the category and the
// allowlisted detail fields below are ever published; raw Prisma/PostgreSQL
// output stays inside the runner because it can name production objects.
const CATEGORIES = Object.freeze(['SCHEMA_MATCH', 'SCHEMA_DRIFT', 'CONFIGURATION_ERROR', 'CONNECTION_ERROR',
  'AUTHENTICATION_ERROR', 'PRIVILEGE_ERROR', 'ENGINE_ERROR', 'TIMEOUT', 'STALE_COMMIT', 'GITHUB_ERROR', 'UNKNOWN_ERROR']);
const REASONS = Object.freeze(['missing-configuration', 'endpoint', 'database-name', 'schema-file', 'invalid-pr',
  'overprivileged', 'insufficient', 'engine-preflight', 'spawn', 'terminated', 'output-limit', 'introspection-query',
  'tls', 'connect-timeout', 'head-changed', 'expected-head', 'channel-binding', 'unexpected-output', 'url-parameter', 'native-safeguards']);

// Database-native safeguards that `prisma migrate diff` cannot see. Production
// once lacked every one of them while Prisma-level parity looked close to clean
// (see migration 20261130120000_repair_unexecuted_migration_objects). A migration
// that adds, changes or deliberately removes one updates this list in the same PR.
const NATIVE_SAFEGUARDS = Object.freeze({
  // name: [table, exact pg_get_constraintdef] in schema public.
  constraints: {
    bookings_room_time_no_overlap: ['bookings', `EXCLUDE USING gist (room_id WITH =, tsrange(starts_at, ends_at, '[)'::text) WITH &&) WHERE ((status <> ALL (ARRAY['CANCELLED'::"BookingStatus", 'NO_SHOW'::"BookingStatus"])))`],
    financial_ledger_entries_direction_check: ['financial_ledger_entries', `CHECK ((direction = ANY (ARRAY['DEBIT'::text, 'CREDIT'::text])))`],
    financial_ledger_entries_amount_check: ['financial_ledger_entries', 'CHECK ((amount_usd > (0)::numeric))'],
    studio_policies_enforcement_check: ['studio_policies', `CHECK ((enforcement = ANY (ARRAY['ADVISORY'::text, 'CONTROLLED'::text, 'HARD'::text])))`],
    studio_policies_status_check: ['studio_policies', `CHECK ((status = ANY (ARRAY['DRAFT'::text, 'ACTIVE'::text, 'RETIRED'::text])))`],
    policy_exceptions_status_check: ['policy_exceptions', `CHECK ((status = ANY (ARRAY['REQUESTED'::text, 'APPROVED'::text, 'REJECTED'::text, 'ESCALATED'::text, 'APPLIED'::text, 'EXPIRED'::text, 'REVOKED'::text])))`],
  },
  // Enabled row triggers on public.admin_audit_logs calling a function whose
  // body (whitespace-normalised) refuses the change.
  auditTriggers: { admin_audit_logs_no_update: 'UPDATE', admin_audit_logs_no_delete: 'DELETE' },
  auditFunctionBody: "BEGIN RAISE EXCEPTION 'Administrative audit logs are immutable'; END;",
});

// Read-only catalog check of schema public, independent of the role's
// search_path. Throws SCHEMA_DRIFT (reason native-safeguards); the message names
// missing objects for local use but is never published.
async function assertNativeSafeguards(client) {
  const { rows: constraints } = await client.query(`SELECT c.conname, r.relname AS tbl, pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
    WHERE c.connamespace = 'public'::regnamespace AND c.conname = ANY($1)`, [Object.keys(NATIVE_SAFEGUARDS.constraints)]);
  const { rows: triggers } = await client.query(`SELECT t.tgname, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t
    WHERE t.tgrelid = to_regclass('public.admin_audit_logs') AND t.tgenabled = 'O' AND NOT t.tgisinternal`);
  const { rows: functions } = await client.query(`SELECT prosrc FROM pg_proc
    WHERE proname = 'prevent_admin_audit_log_mutation' AND pronamespace = 'public'::regnamespace`);
  const problems = [];
  for (const [name, [table, def]] of Object.entries(NATIVE_SAFEGUARDS.constraints)) {
    const found = constraints.filter(row => row.conname === name);
    if (found.length !== 1 || found[0].tbl !== table || found[0].def !== def) problems.push(name);
  }
  for (const [name, op] of Object.entries(NATIVE_SAFEGUARDS.auditTriggers)) {
    const want = `CREATE TRIGGER ${name} BEFORE ${op} ON public.admin_audit_logs FOR EACH ROW EXECUTE FUNCTION prevent_admin_audit_log_mutation()`;
    if (triggers.find(row => row.tgname === name)?.def !== want) problems.push(name);
  }
  if (functions.length !== 1 || functions[0].prosrc.replace(/\s+/g, ' ').trim() !== NATIVE_SAFEGUARDS.auditFunctionBody) {
    problems.push('prevent_admin_audit_log_mutation');
  }
  if (problems.length) {
    throw new ParityError('SCHEMA_DRIFT', `Database-native safeguards missing or different: ${problems.join(', ')}`, { reason: 'native-safeguards' });
  }
}

class ParityError extends Error {
  constructor(category, message, detail = {}) {
    super(message);
    this.category = CATEGORIES.includes(category) ? category : 'UNKNOWN_ERROR';
    this.detail = publicDetail(detail);
  }
}

function publicDetail(detail = {}) {
  const out = {};
  if (/^P\d{4}$/.test(detail.prismaCode || '')) out.prismaCode = detail.prismaCode;
  if (/^[0-9A-Z]{5}$/.test(detail.sqlstate || '')) out.sqlstate = detail.sqlstate;
  if (REASONS.includes(detail.reason)) out.reason = detail.reason;
  return out;
}

// Prisma's documented common/migrate error codes. Anything else falls through
// to the text rules, which only ever choose a category, never copy text.
const PRISMA_CODES = Object.freeze({
  P1000: 'AUTHENTICATION_ERROR', P1001: 'CONNECTION_ERROR', P1002: 'CONNECTION_ERROR', P1003: 'CONFIGURATION_ERROR',
  P1008: 'TIMEOUT', P1009: 'CONFIGURATION_ERROR', P1010: 'PRIVILEGE_ERROR', P1011: 'CONNECTION_ERROR',
  P1012: 'CONFIGURATION_ERROR', P1013: 'CONFIGURATION_ERROR', P1017: 'CONNECTION_ERROR',
});

function classifyPrisma(result) {
  if (result.error?.code === 'ETIMEDOUT') return { category: 'TIMEOUT' };
  if (result.error?.code === 'ENOBUFS') return { category: 'ENGINE_ERROR', reason: 'output-limit' };
  if (result.error) return { category: 'ENGINE_ERROR', reason: 'spawn' };
  if (result.status === null) return { category: 'ENGINE_ERROR', reason: 'terminated' };
  // A match needs both the exit code AND Prisma's own empty-diff line (identical
  // in 5.22 and 6.19), so a CLI change to --exit-code can never pass silently.
  if (result.status === 0) return /^No difference detected\.\s*$/.test(result.stdout || '')
    ? { category: 'SCHEMA_MATCH' } : { category: 'UNKNOWN_ERROR', reason: 'unexpected-output' };
  if (result.status === 2) return { category: 'SCHEMA_DRIFT' };
  const text = `${result.stdout || ''}\n${result.stderr || ''}`;
  const prismaCode = text.match(/\b(P[1-4]\d{3})\b/)?.[1];
  if (PRISMA_CODES[prismaCode]) return { category: PRISMA_CODES[prismaCode], prismaCode };
  const rules = [
    // Prisma's engine enforces channel_binding=require; node-postgres ignores it,
    // so the read-only safeguards can pass on a URL Prisma then refuses.
    [/channel binding/i, 'AUTHENTICATION_ERROR', 'channel-binding'],
    [/authentication (failed|error)/i, 'AUTHENTICATION_ERROR'],
    [/permission denied|insufficient privilege|must be owner/i, 'PRIVILEGE_ERROR'],
    [/statement timeout|lock timeout|canceling statement/i, 'TIMEOUT'],
    [/\b(tls|ssl)\b|certificate/i, 'CONNECTION_ERROR', 'tls'],
    [/can't reach|connection (refused|reset|closed)|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i, 'CONNECTION_ERROR'],
    [/db error|error querying the database/i, 'ENGINE_ERROR', 'introspection-query'],
    [/schema engine|panicked|RUST_BACKTRACE|binaries\.prisma\.sh|engine/i, 'ENGINE_ERROR'],
  ];
  for (const [pattern, category, reason] of rules) if (pattern.test(text)) return { category, prismaCode, reason };
  return { category: 'UNKNOWN_ERROR', prismaCode };
}

function classifyDatabaseError(error) {
  if (error instanceof ParityError) return error;
  const code = typeof error?.code === 'string' ? error.code : '';
  const message = String(error?.message || '');
  const sqlstate = /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
  let category = 'UNKNOWN_ERROR', reason;
  if (['28P01', '28000'].includes(code)) category = 'AUTHENTICATION_ERROR';
  else if (code === '3D000') { category = 'CONFIGURATION_ERROR'; reason = 'database-name'; }
  else if (['42501', '42000'].includes(code)) { category = 'PRIVILEGE_ERROR'; reason = 'insufficient'; }
  else if (['57014', '55P03'].includes(code)) category = 'TIMEOUT';
  else if (/^(08|53|57P)/.test(code) || ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT',
    'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(code)) category = 'CONNECTION_ERROR';
  else if (/timeout/i.test(message)) { category = 'CONNECTION_ERROR'; reason = 'connect-timeout'; }
  else if (/\b(ssl|tls)\b|certificate/i.test(message)) { category = 'CONNECTION_ERROR'; reason = 'tls'; }
  else if (/connection terminated|server closed/i.test(message)) category = 'CONNECTION_ERROR';
  return new ParityError(category, `Database access failed (${category}).`, { sqlstate, reason });
}

function runPrisma(controlRoot, args, database, timeout) {
  const env = childEnv(database);
  if (!database) delete env.DATABASE_URL;
  return spawnSync(process.execPath, [path.join(controlRoot, 'node_modules/prisma/build/index.js'), ...args], {
    cwd: controlRoot, env, encoding: 'utf8', timeout,
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024,
  });
}

// Raw result for disposable test databases only: never call this with production.
function rawSchemaDiff(controlRoot, schemaFile, database, { timeout = 300000, verifyTls = false } = {}) {
  if (verifyTls) database = withVerifiedTls(database);
  // The URL reaches Prisma only through the child's DATABASE_URL, never argv,
  // so it cannot appear in process listings or in an echoed command line.
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'oiano-live-'));
  try {
    const live = path.join(folder, 'live.prisma');
    fs.writeFileSync(live, 'datasource db {\n  provider = "postgresql"\n  url      = env("DATABASE_URL")\n}\n');
    return runPrisma(controlRoot, ['migrate', 'diff', '--from-schema-datasource', live,
      '--to-schema-datamodel', schemaFile, '--exit-code'], database, timeout);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

function schemaParity(controlRoot, schemaFile, database, { timeout = 300000, verifyTls = false } = {}) {
  console.log('Schema parity: starting.');
  // Separate a missing or unrunnable engine from a database problem. No URL is given.
  const engine = runPrisma(controlRoot, ['--version'], undefined, 180000);
  if (engine.error || engine.status !== 0) {
    const { category, reason } = engine.error?.code === 'ETIMEDOUT' ? { category: 'TIMEOUT' } : { category: 'ENGINE_ERROR', reason: 'engine-preflight' };
    throw new ParityError(category, `Schema parity failed (${category}); the Prisma engine could not start.`, { reason });
  }
  const outcome = classifyPrisma(rawSchemaDiff(controlRoot, schemaFile, database, { timeout, verifyTls }));
  if (outcome.category !== 'SCHEMA_MATCH') {
    const drift = outcome.category === 'SCHEMA_DRIFT' ? ' (schema differs)' : '';
    throw new ParityError(outcome.category, `Schema parity failed${drift} (${outcome.category}); inspect privately before retrying.`, outcome);
  }
  console.log('Schema parity: passed.');
  return outcome;
}

function migrations(root) {
  const folder = path.join(root, 'prisma/migrations');
  return fs.readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => {
    const sql = fs.readFileSync(path.join(folder, entry.name, 'migration.sql'), 'utf8');
    const lf = sql.replace(/\r\n/g, '\n');
    const hash = value => createHash('sha256').update(value).digest('hex');
    // Prisma accepts CRLF/LF equivalents; hand-run Windows deployments and
    // Linux CI must agree without accepting any changed SQL.
    return { name: entry.name, checksum: hash(lf), checksums: [...new Set([hash(sql), hash(lf), hash(lf.replace(/\n/g, '\r\n'))])] };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

function assertHistory(rows, expected) {
  const active = rows.filter(row => !row.rolled_back_at);
  if (active.some(row => !row.finished_at) || active.length !== expected.length) {
    throw new Error('Production migration history is incomplete or differs from the approved baseline.');
  }
  const completed = new Map(active.map(row => [row.migration_name, row.checksum]));
  if (completed.size !== expected.length || expected.some(item => !(item.checksums || [item.checksum]).includes(completed.get(item.name)))) {
    throw new Error('Production migration checksums differ from the approved baseline.');
  }
}

function assertRecipe(base, candidate, recipe) {
  const byName = new Map(candidate.map(item => [item.name, item.checksum]));
  if (base.some(item => byName.get(item.name) !== item.checksum)) {
    throw new Error('The candidate changes or removes an existing migration; rebase and reconcile first.');
  }
  const baseline = new Set(base.map(item => item.name));
  const pending = candidate.filter(item => !baseline.has(item.name)).map(item => item.name);
  if (JSON.stringify(pending) !== JSON.stringify(recipe.migrations)) {
    throw new Error('Candidate migrations do not match this stage. Merge the preceding stage first.');
  }
}

function assertApprovalEnvironment(environment) {
  if (!environment.protection_rules?.some(rule => rule.type === 'required_reviewers' && rule.reviewers?.length)) {
    throw new Error('Production must have at least one required reviewer before this workflow can run.');
  }
}

async function github(route, { method = 'GET', body, token = process.env.GH_TOKEN } = {}) {
  if (!token) throw new Error('GitHub token is missing.');
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${route}`, {
    method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`GitHub request failed (${response.status}).`);
  return response.json();
}

function output(name, value) {
  if (!/^[a-z_]+$/.test(name) || /[\r\n]/.test(String(value))) throw new Error('Invalid workflow output.');
  fs.appendFileSync(requireValue(process.env, 'GITHUB_OUTPUT'), `${name}=${value}\n`);
}

function summary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');
}

module.exports = { requireValue, databaseUrl, childEnv, quietRun, schemaParity, rawSchemaDiff, migrations,
  CATEGORIES, ParityError, publicDetail, classifyPrisma, classifyDatabaseError, connectionModes, assertParityUrlParameters, withVerifiedTls,
  NATIVE_SAFEGUARDS, assertNativeSafeguards,
  assertHistory, assertRecipe, assertApprovalEnvironment, github, output, summary };
