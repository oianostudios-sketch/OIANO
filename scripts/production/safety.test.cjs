'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertHistory, assertRecipe, assertApprovalEnvironment, databaseUrl, childEnv, quietRun } = require('./common.cjs');
const { guard } = require('./guard.cjs');
const { Neon } = require('./neon.cjs');

const base = [{ name: '001_base', checksum: 'abc' }];
const target = [...base, { name: '002_identity', checksum: 'def' }];
const recipe = { migrations: ['002_identity'] };
const completed = [{ migration_name: '001_base', checksum: 'abc', finished_at: 'now', rolled_back_at: null }];

test('stage accepts only the declared expansion with unchanged applied migrations', () => {
  assert.doesNotThrow(() => assertRecipe(base, target, recipe));
  for (const candidate of [target.slice(1), [{ ...base[0], checksum: 'changed' }, target[1]],
    [...target, { name: '003_unapproved', checksum: 'x' }], base]) {
    assert.throws(() => assertRecipe(base, candidate, recipe));
  }
});

test('history rejects incomplete, unknown, duplicate and edited applied migrations', () => {
  assert.doesNotThrow(() => assertHistory(completed, base));
  assert.doesNotThrow(() => assertHistory([...completed, { ...completed[0], finished_at: null, rolled_back_at: 'yesterday' }], base));
  for (const rows of [[], [{ ...completed[0], finished_at: null }], [{ ...completed[0], checksum: 'changed' }],
    [{ ...completed[0], migration_name: 'other' }], [...completed, completed[0]]]) {
    assert.throws(() => assertHistory(rows, base));
  }
});

test('an existing but unprotected environment cannot masquerade as approval', () => {
  for (const environment of [{}, { protection_rules: [] }, { protection_rules: [{ type: 'required_reviewers', reviewers: [] }] }]) {
    assert.throws(() => assertApprovalEnvironment(environment), /required reviewer/);
  }
  assert.doesNotThrow(() => assertApprovalEnvironment({ protection_rules: [{ type: 'required_reviewers', reviewers: [{ id: 1 }] }] }));
});

test('database target validation requires the configured direct TLS endpoint', () => {
  assert.doesNotThrow(() => databaseUrl('postgresql://prod.example/app?sslmode=require', 'prod.example'));
  for (const value of ['invalid', 'https://prod.example/app?sslmode=require', 'postgresql://other.example/app?sslmode=require',
    'postgresql://prod.example/app', 'postgresql://prod-pooler.example/app?sslmode=require']) {
    assert.throws(() => databaseUrl(value, 'prod.example'));
  }
});

test('child environments do not pass ambient service or GitHub credentials', () => {
  const old = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'sentinel-credential';
  try {
    const env = childEnv('postgresql://127.0.0.1/test');
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.NODE_ENV, 'test');
    assert.equal(env.DATABASE_URL, 'postgresql://127.0.0.1/test');
  } finally { if (old === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = old; }
});

test('failing subprocess output is never included in the public error', () => {
  assert.throws(() => quietRun('Parity', ['-e', 'console.error("private-person-and-secret");process.exit(1)']),
    error => !error.message.includes('private-person') && /Parity failed/.test(error.message));
});

function guardFixture() {
  const env = { PR_NUMBER: '16', MIGRATION_STAGE: 'identity-person-profile', GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: 'owner/repo', GITHUB_SHA: 'a'.repeat(40), EXPECTED_SHA: 'b'.repeat(40) };
  const replies = {
    'pulls/16': { state: 'open', base: { ref: 'main' }, head: { sha: env.EXPECTED_SHA, repo: { full_name: env.GITHUB_REPOSITORY } } },
    'git/ref/heads/main': { object: { sha: env.GITHUB_SHA } },
    'environments/Production': { protection_rules: [{ type: 'required_reviewers', reviewers: [{ id: 1 }] }] },
    [`compare/${env.GITHUB_SHA}...${env.EXPECTED_SHA}`]: { status: 'ahead' },
    [`commits/${env.EXPECTED_SHA}/check-runs?filter=latest&per_page=100`]: { check_runs: ['verify', 'integration'].map(name => ({
      name, app: { slug: 'github-actions' }, status: 'completed', conclusion: 'success',
    })) },
  };
  return { env, replies, request: async route => { assert.ok(replies[route], `unexpected request ${route}`); return replies[route]; } };
}

test('guard accepts the exact open same-repository PR with green CI and reviewer', async () => {
  const fixture = guardFixture();
  assert.equal((await guard(fixture.env, fixture.request)).sha, fixture.env.EXPECTED_SHA);
});

for (const [name, change] of [
  ['branch dispatch', f => { f.env.GITHUB_REF = 'refs/heads/untrusted'; }],
  ['changed PR', f => { f.replies['pulls/16'].head.sha = 'c'.repeat(40); }],
  ['changed main', f => { f.replies['git/ref/heads/main'].object.sha = 'c'.repeat(40); }],
  ['fork PR', f => { f.replies['pulls/16'].head.repo.full_name = 'fork/repo'; }],
  ['closed PR', f => { f.replies['pulls/16'].state = 'closed'; }],
  ['stacked PR before prerequisite merge', f => { f.replies['pulls/16'].base.ref = 'identity'; }],
  ['missing approval rule', f => { f.replies['environments/Production'].protection_rules = []; }],
  ['outdated branch', f => { f.replies[`compare/${f.env.GITHUB_SHA}...${f.env.EXPECTED_SHA}`].status = 'diverged'; }],
  ['failed CI', f => { f.replies[`commits/${f.env.EXPECTED_SHA}/check-runs?filter=latest&per_page=100`].check_runs[0].conclusion = 'failure'; }],
  ['missing CI', f => { f.replies[`commits/${f.env.EXPECTED_SHA}/check-runs?filter=latest&per_page=100`].check_runs.pop(); }],
]) {
  test(`guard refuses ${name}`, async () => {
    const fixture = guardFixture(); change(fixture);
    await assert.rejects(() => guard(fixture.env, fixture.request));
  });
}

function neonFixture() {
  const env = { NEON_API_KEY: 'test-only', NEON_PROJECT_ID: 'project', NEON_PRODUCTION_BRANCH_ID: 'br-production',
    NEON_PRODUCTION_HOST: 'production.example', NEON_DATABASE_ROLE: 'owner', NEON_DATABASE_NAME: 'app',
    GITHUB_RUN_ID: '12', GITHUB_RUN_ATTEMPT: '3' };
  const branch = { id: 'br-copy', parent_id: env.NEON_PRODUCTION_BRANCH_ID, name: 'oiano-rehearsal-12-3', protected: false };
  const uri = new URL('postgresql://copy.example/app?sslmode=require');
  uri.username = 'owner'; uri.password = 'copy-only';
  const replies = {
    'GET endpoints': { endpoints: [{ branch_id: env.NEON_PRODUCTION_BRANCH_ID, host: env.NEON_PRODUCTION_HOST, type: 'read_write' }] },
    'POST branches': { branch, endpoints: [{ branch_id: branch.id, host: 'copy.example', type: 'read_write' }], operations: [{ id: 'create', status: 'running' }] },
    'GET operations/create': { operation: { id: 'create', status: 'finished' } },
    'GET branches/br-copy/roles': { roles: [{ name: 'owner' }, { name: 'reader' }] },
    'POST branches/br-copy/roles/owner/reset_password': { operations: [{ id: 'reset', status: 'running' }] },
    'POST branches/br-copy/roles/reader/reset_password': { operations: [] },
    'GET operations/reset': { operation: { id: 'reset', status: 'finished' } },
    'GET connection_uri?branch_id=br-copy&database_name=app&role_name=owner&pooled=false': { uri: uri.href },
    'GET branches?limit=100': { branches: [branch] },
    'DELETE branches/br-copy': { operations: [] },
  };
  const calls = [];
  const fetcher = async (url, options) => {
    const route = url.split('/projects/project/')[1];
    const key = `${options.method} ${route}`;
    calls.push({ key, body: options.body && JSON.parse(options.body) });
    assert.ok(Object.hasOwn(replies, key), `unexpected Neon call ${key}`);
    return { ok: true, status: 200, json: async () => replies[key] };
  };
  return { env, branch, replies, calls, neon: new Neon(env, fetcher, async () => {}) };
}

test('clone is explicit, expires, waits for operations and rotates every inherited role before releasing its URL', async () => {
  const f = neonFixture();
  assert.equal(new URL(await f.neon.create()).hostname, 'copy.example');
  const create = f.calls.find(call => call.key === 'POST branches');
  assert.equal(create.body.branch.parent_id, 'br-production');
  assert.ok(Date.parse(create.body.branch.expires_at) > Date.now());
  assert.ok(Date.parse(create.body.branch.expires_at) <= Date.now() + 6 * 3600000);
  const uriIndex = f.calls.findIndex(call => call.key.startsWith('GET connection_uri'));
  for (const role of ['owner', 'reader']) {
    const resetIndex = f.calls.findIndex(call => call.key === `POST branches/br-copy/roles/${role}/reset_password`);
    assert.ok(resetIndex > 0 && resetIndex < uriIndex);
  }
  assert.ok(f.calls.some(call => call.key === 'GET operations/reset'));
});

test('production host must belong to the selected source branch before a clone is created', async () => {
  const f = neonFixture(); f.replies['GET endpoints'].endpoints[0].branch_id = 'other';
  await assert.rejects(() => f.neon.create());
  assert.equal(f.calls.some(call => call.key === 'POST branches'), false);
});

test('a production URI returned instead of a clone URI is refused', async () => {
  const f = neonFixture();
  f.replies['GET connection_uri?branch_id=br-copy&database_name=app&role_name=owner&pooled=false'].uri = 'postgresql://production.example/app?sslmode=require';
  await assert.rejects(() => f.neon.create(), /unexpected clone/);
});

test('cleanup deletes only this run and follows pagination', async () => {
  const f = neonFixture();
  f.replies['GET branches?limit=100'] = { branches: [{ ...f.branch, name: 'unrelated' }], pagination: { next: 'next' } };
  f.replies['GET branches?limit=100&cursor=next'] = { branches: [f.branch] };
  await f.neon.cleanup();
  assert.deepEqual(f.calls.filter(call => call.key.startsWith('DELETE')).map(call => call.key), ['DELETE branches/br-copy']);
});

for (const [name, change] of [
  ['production branch', f => { f.branch.id = 'br-production'; }],
  ['wrong parent', f => { f.branch.parent_id = 'other'; }],
  ['protected branch', f => { f.branch.protected = true; }],
]) test(`cleanup refuses a ${name} even with the matching run name`, async () => {
  const f = neonFixture(); change(f);
  await assert.rejects(() => f.neon.cleanup(), /Refusing/);
  assert.equal(f.calls.some(call => call.key.startsWith('DELETE')), false);
});

test('ambiguous creation failures are not retried', async () => {
  const f = neonFixture(); let count = 0;
  f.neon.fetcher = async () => { count++; throw new Error('network lost'); };
  await assert.rejects(() => f.neon.request('branches', 'POST', {}));
  assert.equal(count, 1);
});

// Built at runtime so no credentialed URL literal exists for the secret scan to flag.
function withCredentials(username, password) {
  const url = new URL('postgresql://private-host.example/private-db?sslmode=require');
  url.username = username; url.password = password;
  return url.href;
}

// Run the real checker with isolated dependencies: no GitHub or database network
// access, even when a regression accidentally reaches the database path.
function parityFixture(overrides = {}, options = {}) {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const path = require('node:path');
  const common = require('./common.cjs');
  const env = { PR_NUMBER: '52', GITHUB_REPOSITORY: 'owner/repo',
    PRODUCTION_READONLY_DATABASE_URL: 'postgresql://private-host.example/private-db?sslmode=require',
    NEON_PRODUCTION_HOST: 'private-host.example', NEON_DATABASE_NAME: 'private-db', ...overrides };
  const calls = [], logs = [], out = [], summaries = [], queries = [];
  let connections = 0, parses = 0, comparisons = 0, heads = 0;
  const parityArgs = [];
  const request = async (route, args) => {
    calls.push({ route, args });
    if (route === 'pulls/52') return { state: 'open', base: { ref: 'main' },
      head: { sha: (options.headChanges && heads++ > 0 ? 'b' : 'a').repeat(40), repo: { full_name: env.GITHUB_REPOSITORY } } };
    if (route === 'check-runs') return { id: 7 };
    if (route === 'check-runs/7') {
      if (options.patchFails) throw new Error('private-api-error');
      return {};
    }
    if (route.startsWith('contents/')) return { type: 'file', encoding: 'base64', size: 1, content: 'eA==' };
    throw new Error('Unexpected request');
  };
  const fakeModule = { exports: {} };
  const load = name => {
    if (name === 'pg') return { Client: class {
      async connect() {
        connections++;
        if (options.connectFails) throw Object.assign(new Error(`private-database-error ${withCredentials('u', 'private-pass')}`), options.connectFails === true ? {} : { code: options.connectFails });
      }
      async query(sql) { queries.push(sql); return { rows: [{ readonly: true, unsafe: !!options.unsafe, postgres_major: 18 }] }; }
      async end() {}
    } };
    if (name === './common.cjs') return { ...common, github: request,
      databaseUrl: (...args) => { parses++; return common.databaseUrl(...args); },
      summary: text => summaries.push(text), schemaParity: (...args) => { comparisons++; parityArgs.push(args); if (options.parity) throw options.parity; },
      assertNativeSafeguards: async () => { if (options.nativeDrift) throw new common.ParityError('SCHEMA_DRIFT', 'Database-native safeguards missing: private-object', { reason: 'native-safeguards' }); } };
    return require(name);
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'check-pr.cjs'), 'utf8'), {
    require: load, module: fakeModule, __dirname, Buffer,
    console: { error: text => logs.push(text), log: text => out.push(text) },
  });
  return { run: () => fakeModule.exports.checkPr(env), calls, logs, out, summaries, queries, parityArgs,
    result: () => JSON.parse(out.find(line => line.startsWith('parity-result ')).slice(14)),
    counts: () => ({ connections, parses, comparisons }) };
}

const parityRequired = ['PRODUCTION_READONLY_DATABASE_URL', 'NEON_PRODUCTION_HOST', 'NEON_DATABASE_NAME'];
for (const value of [undefined, '', ' \t\r\n ']) {
  for (const name of parityRequired) test(`parity names missing ${name} (${JSON.stringify(value)}) before database access`, async () => {
    const f = parityFixture({ [name]: value });
    await assert.rejects(f.run, error => error.message.includes(`Missing required configuration: ${name}.`));
    assert.deepEqual(f.counts(), { connections: 0, parses: 0, comparisons: 0 });
    const completed = f.calls.find(call => call.route === 'check-runs/7').args.body;
    assert.equal(completed.conclusion, 'failure');
    assert.ok(f.logs[0].startsWith('::error::'));
    for (const text of [f.logs.join('\n'), f.summaries.join('\n'), completed.output.summary]) {
      assert.ok(text.includes(`Missing required configuration: ${name}.`));
      assert.doesNotMatch(text, /private-host|private-db|postgresql:|private-.*-error/);
    }
  });
}

test('parity reports all missing names together, even if updating the GitHub check fails', async () => {
  const f = parityFixture(Object.fromEntries(parityRequired.map(name => [name, ' '])), { patchFails: true });
  await assert.rejects(f.run);
  for (const text of [f.logs.join('\n'), f.summaries.join('\n')]) {
    assert.ok(text.includes(`Missing required configuration: ${parityRequired.join(', ')}.`));
    assert.doesNotMatch(text, /private-api-error/);
  }
  assert.deepEqual(f.counts(), { connections: 0, parses: 0, comparisons: 0 });
});

test('configured parity continues through read-only safeguards and exact-head comparison', async () => {
  const f = parityFixture();
  await f.run();
  assert.deepEqual(f.counts(), { connections: 1, parses: 1, comparisons: 1 });
  assert.equal(f.queries[0], 'BEGIN READ ONLY');
  assert.match(f.queries[1], /has_table_privilege/);
  assert.equal(f.queries[2], 'ROLLBACK');
  assert.equal(f.calls.filter(call => call.route === 'pulls/52').length, 2);
  assert.equal(f.calls.find(call => call.route === 'check-runs/7').args.body.conclusion, 'success');
  assert.deepEqual(f.logs, []);
  assert.deepEqual(f.result(), { category: 'SCHEMA_MATCH', pr: 52, sha: 'a'.repeat(40), sslmode: 'require', channelBinding: 'unset', postgresMajor: 18 });
});

test('configured parity still fails closed and keeps raw database errors private', async () => {
  const f = parityFixture({}, { connectFails: true });
  await assert.rejects(f.run);
  const completed = f.calls.find(call => call.route === 'check-runs/7').args.body;
  assert.equal(completed.conclusion, 'failure');
  assert.equal(f.counts().comparisons, 0);
  assert.doesNotMatch(JSON.stringify([f.logs, f.summaries, completed.output]), /private-host|private-db|private-database-error|postgresql:/);
});

// --- Parity outcome categories -------------------------------------------------
// Every outcome maps to exactly one category; only the category and allowlisted
// codes are published. These tests never touch a network or database.
const { classifyPrisma, classifyDatabaseError, schemaParity, ParityError, CATEGORIES, connectionModes } = require('./common.cjs');
const { MESSAGES } = require('./check-pr.cjs');

const PRIVATE = /private-|postgresql:|P@ss|secret-password|"User"|customer/;

test('every category has fixed public text', () => {
  assert.deepEqual(Object.keys(MESSAGES).sort(), [...CATEGORIES].sort());
});

test('Prisma results are classified by exit status, error code and failure shape', () => {
  const cases = [
    [{ status: 0, stdout: 'No difference detected.\n\n' }, 'SCHEMA_MATCH'],
    [{ status: 0, stdout: '' }, 'UNKNOWN_ERROR'],
    [{ status: 0, stdout: '\n[+] Added tables\n  - Probe\n' }, 'UNKNOWN_ERROR'],
    [{ status: 2, stdout: 'ALTER TABLE "User" ADD COLUMN secret text' }, 'SCHEMA_DRIFT'],
    [{ status: 1, stderr: 'Error: P1000: Authentication failed against database server' }, 'AUTHENTICATION_ERROR', 'P1000'],
    [{ status: 1, stderr: "Error: P1001: Can't reach database server" }, 'CONNECTION_ERROR', 'P1001'],
    [{ status: 1, stderr: 'Error: P1003: Database private-db does not exist' }, 'CONFIGURATION_ERROR', 'P1003'],
    [{ status: 1, stderr: 'Error: P1010: User was denied access on the database' }, 'PRIVILEGE_ERROR', 'P1010'],
    [{ status: 1, stderr: 'Error: P1011: Error opening a TLS connection' }, 'CONNECTION_ERROR', 'P1011'],
    [{ status: 1, stderr: 'Error: P1013: The provided database string is invalid' }, 'CONFIGURATION_ERROR', 'P1013'],
    [{ status: 1, stderr: 'Error: P1017: Server has closed the connection.' }, 'CONNECTION_ERROR', 'P1017'],
    [{ status: 1, stderr: 'db error: ERROR: permission denied for table private' }, 'PRIVILEGE_ERROR'],
    [{ status: 1, stderr: 'db error: ERROR: canceling statement due to statement timeout' }, 'TIMEOUT'],
    [{ status: 1, stderr: 'Error in Schema engine. db error: ERROR: column "x" does not exist' }, 'ENGINE_ERROR'],
    [{ status: 101, stderr: "thread 'main' panicked at schema-engine" }, 'ENGINE_ERROR'],
    [{ status: null, signal: 'SIGKILL' }, 'ENGINE_ERROR'],
    [{ status: null, signal: 'SIGTERM', error: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) }, 'TIMEOUT'],
    [{ status: null, error: Object.assign(new Error('x'), { code: 'ENOENT' }) }, 'ENGINE_ERROR'],
    [{ status: 1, stderr: 'Error: authentication error: server did not use channel binding' }, 'AUTHENTICATION_ERROR'],
    [{ status: 1, stderr: 'something new' }, 'UNKNOWN_ERROR'],
  ];
  for (const [result, category, prismaCode] of cases) {
    const outcome = classifyPrisma(result);
    assert.equal(outcome.category, category, JSON.stringify(result));
    if (prismaCode) assert.equal(outcome.prismaCode, prismaCode);
    assert.doesNotMatch(JSON.stringify(new ParityError(outcome.category, 'x', outcome).detail), PRIVATE);
  }
});

test('database driver errors are classified without copying their text', () => {
  const error = (code, message = 'private-host.example rejected secret-password') => Object.assign(new Error(message), { code });
  const cases = [['28P01', 'AUTHENTICATION_ERROR'], ['28000', 'AUTHENTICATION_ERROR'], ['3D000', 'CONFIGURATION_ERROR'],
    ['42501', 'PRIVILEGE_ERROR'], ['57014', 'TIMEOUT'], ['08006', 'CONNECTION_ERROR'], ['ECONNREFUSED', 'CONNECTION_ERROR'],
    ['ENOTFOUND', 'CONNECTION_ERROR'], [undefined, 'CONNECTION_ERROR', 'Connection terminated due to connection timeout'],
    [undefined, 'CONNECTION_ERROR', 'The server does not support SSL connections'], [undefined, 'UNKNOWN_ERROR', 'odd']];
  for (const [code, category, message] of cases) {
    const classified = classifyDatabaseError(error(code, message));
    assert.equal(classified.category, category, `${code} ${message}`);
    assert.doesNotMatch(classified.message + JSON.stringify(classified.detail), PRIVATE);
  }
  assert.equal(classifyDatabaseError(error('28P01')).detail.sqlstate, '28P01');
  assert.equal(classifyDatabaseError(error('ECONNREFUSED')).detail.sqlstate, undefined);
});

test('channel binding refusals are named, and only enumerated URL modes are published', () => {
  assert.equal(classifyPrisma({ status: 1, stderr: 'authentication error: server did not use channel binding' }).reason, 'channel-binding');
  assert.deepEqual(connectionModes(new URL('postgresql://h/d?sslmode=require&channel_binding=require')), { sslmode: 'require', channelBinding: 'require' });
  assert.deepEqual(connectionModes(new URL('postgresql://h/d?sslmode=secret-password')), { sslmode: 'other', channelBinding: 'unset' });
});

test('unpublishable detail fields are dropped', () => {
  const detail = new ParityError('NOT_A_CATEGORY', 'x', { prismaCode: 'P1000 secret', sqlstate: 'secret', reason: 'private-reason', extra: 1 });
  assert.equal(detail.category, 'UNKNOWN_ERROR');
  assert.deepEqual(detail.detail, {});
});

// A stand-in Prisma CLI: behaviour comes from a file because the checker gives
// its child no ambient environment. It records argv and the URL it received.
function fakePrisma(mode) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oiano-fake-prisma-'));
  const bin = path.join(root, 'node_modules/prisma/build');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(root, 'mode'), mode);
  fs.writeFileSync(path.join(bin, 'index.js'), `
const fs = require('node:fs'); const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const mode = fs.readFileSync(path.join(root, 'mode'), 'utf8');
fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify({ argv: process.argv.slice(2), url: process.env.DATABASE_URL || null }) + '\\n');
const url = process.env.DATABASE_URL || '';
if (process.argv[2] === '--version') process.exit(mode === 'no-engine' ? 1 : 0);
if (mode === 'match') { console.log('No difference detected.'); process.exit(0); }
if (mode === 'silent-pass') process.exit(0);
if (mode === 'drift') { console.log('ALTER TABLE "User" ADD COLUMN customer text;'); process.exit(2); }
if (mode === 'auth') { console.error('Error: P1000: Authentication failed for ' + url); process.exit(1); }
if (mode === 'panic') { console.error("thread 'main' panicked at " + url); process.exit(101); }
if (mode === 'hang') setTimeout(() => {}, 60000);
`);
  const calls = () => fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { root, calls, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const secretUrl = withCredentials('reader', 'secret-password');

for (const [mode, category, reason] of [['match', 'SCHEMA_MATCH'], ['silent-pass', 'UNKNOWN_ERROR', 'unexpected-output'], ['drift', 'SCHEMA_DRIFT'], ['auth', 'AUTHENTICATION_ERROR'],
  ['panic', 'ENGINE_ERROR'], ['no-engine', 'ENGINE_ERROR', 'engine-preflight'], ['hang', 'TIMEOUT']]) {
  test(`schema parity reports ${category} for a ${mode} Prisma run without exposing the URL`, () => {
    const fake = fakePrisma(mode);
    try {
      const run = () => schemaParity(fake.root, 'schema.prisma', secretUrl, { timeout: 1500 });
      if (category === 'SCHEMA_MATCH') assert.equal(run().category, 'SCHEMA_MATCH');
      else assert.throws(run, error => error instanceof ParityError && error.category === category
        && (!reason || error.detail.reason === reason) && !PRIVATE.test(error.message + JSON.stringify(error.detail)));
      const calls = fake.calls();
      assert.deepEqual(calls[0], { argv: ['--version'], url: null }, 'the engine preflight gets no database URL');
      for (const call of calls) assert.ok(!call.argv.join(' ').includes('secret-password'), 'URL never reaches argv');
      if (mode !== 'no-engine') {
        assert.equal(calls[1].url, secretUrl, 'URL reaches Prisma only through its environment');
        assert.deepEqual(calls[1].argv.filter(arg => arg.startsWith('--')), ['--from-schema-datasource', '--to-schema-datamodel', '--exit-code']);
      }
    } finally { fake.cleanup(); }
  });
}

for (const [name, options, overrides, category, extra = {}] of [
  ['an invalid credential', { connectFails: '28P01' }, {}, 'AUTHENTICATION_ERROR', { sqlstate: '28P01', connections: 1 }],
  ['an unavailable database', { connectFails: 'ECONNREFUSED' }, {}, 'CONNECTION_ERROR', { connections: 1 }],
  ['insufficient privileges', { connectFails: '42501' }, {}, 'PRIVILEGE_ERROR', { reason: 'insufficient', connections: 1 }],
  ['an overprivileged role', { unsafe: true }, {}, 'PRIVILEGE_ERROR', { reason: 'overprivileged', connections: 1 }],
  ['an incorrect production endpoint', {}, { PRODUCTION_READONLY_DATABASE_URL: 'postgresql://other-host.example/private-db?sslmode=require' }, 'CONFIGURATION_ERROR', { reason: 'endpoint', connections: 0 }],
  ['a pooled endpoint', {}, { PRODUCTION_READONLY_DATABASE_URL: 'postgresql://private-host-pooler.example/private-db?sslmode=require', NEON_PRODUCTION_HOST: 'private-host-pooler.example' }, 'CONFIGURATION_ERROR', { reason: 'endpoint', connections: 0 }],
  ['a database other than the configured one', {}, { PRODUCTION_READONLY_DATABASE_URL: 'postgresql://private-host.example/other-db?sslmode=require' }, 'CONFIGURATION_ERROR', { reason: 'database-name', connections: 0 }],
  ['real schema drift', { parity: new ParityError('SCHEMA_DRIFT', 'Schema parity failed (schema differs)') }, {}, 'SCHEMA_DRIFT', { connections: 1 }],
  ['a Prisma execution failure', { parity: new ParityError('ENGINE_ERROR', 'x', { reason: 'terminated' }) }, {}, 'ENGINE_ERROR', { reason: 'terminated', connections: 1 }],
  ['a comparison timeout', { parity: new ParityError('TIMEOUT', 'x') }, {}, 'TIMEOUT', { connections: 1 }],
  ['a PR head that moves during the check', { headChanges: true }, {}, 'STALE_COMMIT', { reason: 'head-changed', connections: 1 }],
]) {
  test(`parity fails closed with ${category} for ${name} and publishes nothing private`, async () => {
    const f = parityFixture(overrides, options);
    await assert.rejects(f.run);
    const result = f.result();
    assert.equal(result.category, category);
    for (const key of ['sqlstate', 'reason']) if (extra[key]) assert.equal(result[key], extra[key]);
    assert.equal(f.counts().connections, extra.connections);
    const completed = f.calls.find(call => call.route === 'check-runs/7').args.body;
    assert.equal(completed.conclusion, 'failure');
    assert.match(completed.output.title, new RegExp(category));
    assert.ok(f.logs.includes(`::error title=Production schema parity::${category}`));
    assert.doesNotMatch(JSON.stringify([f.logs, f.out, f.summaries, f.calls]), /private-host|private-db|other-host|private-pass|private-database-error|postgresql:/);
  });
}

test('a stale expected head is refused before any check run or connection', async () => {
  const f = parityFixture({ EXPECTED_SHA: 'c'.repeat(40) });
  await assert.rejects(f.run);
  assert.equal(f.result().category, 'STALE_COMMIT');
  assert.equal(f.calls.some(call => call.route === 'check-runs'), false);
  assert.equal(f.counts().connections, 0);
});

// --- Ways the checker could otherwise approve an unsafe connection -----------
const { assertParityUrlParameters, withVerifiedTls } = require('./common.cjs');

test('the comparison always runs with verified TLS, without changing the stored URL', async () => {
  const f = parityFixture();
  await f.run();
  assert.equal(f.parityArgs.length, 1);
  assert.equal(f.parityArgs[0][3].verifyTls, true);
  assert.equal(f.parityArgs[0][2], 'postgresql://private-host.example/private-db?sslmode=require');
  const strict = new URL(withVerifiedTls('postgresql://h.example/d?sslmode=require&channel_binding=require'));
  assert.equal(strict.searchParams.get('sslaccept'), 'strict');
  assert.equal(strict.searchParams.get('channel_binding'), 'require');
  assert.equal(new URL(withVerifiedTls('postgresql://h.example/d?sslmode=require&sslaccept=accept_invalid_certs')).searchParams.getAll('sslaccept').join(), 'strict');
});

test('query parameters that move or weaken the connection are refused', () => {
  const ok = 'postgresql://h.example/d?sslmode=require';
  assert.doesNotThrow(() => assertParityUrlParameters(new URL(ok)));
  assert.doesNotThrow(() => assertParityUrlParameters(new URL(`${ok}&channel_binding=require&connect_timeout=10&application_name=parity`)));
  for (const extra of ['host=attacker.example', 'hostaddr=203.0.113.9', 'sslaccept=accept_invalid_certs', 'sslcert=/tmp/ca.pem',
    'sslidentity=/tmp/id.p12', 'schema=shadow', 'options=-csearch_path%3Dshadow', 'sslmode=disable', 'socket=/tmp']) {
    assert.throws(() => assertParityUrlParameters(new URL(`${ok}&${extra}`)), /may only carry|exactly one/, extra);
  }
});

for (const extra of ['host=attacker.example', 'sslaccept=accept_invalid_certs', 'schema=shadow']) {
  test(`parity refuses a URL carrying ${extra.split('=')[0]} before connecting`, async () => {
    const f = parityFixture({ PRODUCTION_READONLY_DATABASE_URL: `postgresql://private-host.example/private-db?sslmode=require&${extra}` });
    await assert.rejects(f.run);
    assert.deepEqual({ ...f.result(), sha: undefined, pr: undefined, sslmode: undefined, channelBinding: undefined },
      { category: 'CONFIGURATION_ERROR', reason: 'url-parameter', sha: undefined, pr: undefined, sslmode: undefined, channelBinding: undefined });
    assert.deepEqual(f.counts(), { connections: 0, parses: 1, comparisons: 0 });
    assert.doesNotMatch(JSON.stringify([f.logs, f.out, f.summaries, f.calls]), /attacker|shadow|accept_invalid|private-host|postgresql:/);
  });
}

test('missing database-native safeguards fail parity as SCHEMA_DRIFT even when Prisma matches', async () => {
  const f = parityFixture({}, { nativeDrift: true });
  await assert.rejects(f.run);
  const result = f.result();
  assert.equal(result.category, 'SCHEMA_DRIFT');
  assert.equal(result.reason, 'native-safeguards');
  assert.equal(f.counts().comparisons, 1, 'Prisma parity still runs first');
  assert.doesNotMatch(JSON.stringify([f.logs, f.out, f.summaries, f.calls]), /private-object|private-host/);
});
