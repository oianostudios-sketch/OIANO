'use strict';

// Production is Neon over TLS, and its connection strings carry
// channel_binding=require. Run the trusted Prisma against a disposable TLS +
// SCRAM server to prove how the checker behaves with those settings:
// - channel binding completes over TLS and its refusal is named;
// - Prisma's own default accepts ANY certificate, so the checker's comparison
//   must run with verified TLS, which refuses an untrusted certificate and
//   accepts a CA-trusted one with the right hostname.
// TLS_CA_TRUSTED=1 means CI installed this server's issuing CA in the system store.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { rawSchemaDiff, classifyPrisma } = require('./common.cjs');

const root = path.resolve(__dirname, '../..');
const trusted = process.env.TLS_CA_TRUSTED === '1';

function tlsUrl(params) {
  const url = new URL(process.env.TLS_DATABASE_URL || 'invalid:');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname), 'Only disposable local databases may be tested');
  assert.match(url.pathname, /(?:_|\/)test(?:_|$)/);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.href;
}

test(`Prisma over TLS with channel binding; certificate ${trusted ? 'trusted' : 'untrusted'}`, { timeout: 300000 }, () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'oiano-tls-test-'));
  try {
    // An empty database matches a schema with no models: a match needs only a
    // successful authenticated introspection.
    const empty = path.join(folder, 'empty.prisma');
    fs.writeFileSync(empty, 'datasource db {\n  provider = "postgresql"\n  url      = env("DATABASE_URL")\n}\n');
    const show = r => `status ${r.status}, signal ${r.signal}, error ${r.error?.code}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`;
    const neon = { sslmode: 'require', channel_binding: 'require' };

    // Prisma's default: encrypted, certificate NOT verified. Shown, not relied on.
    const unverified = rawSchemaDiff(root, empty, tlsUrl(neon));
    assert.equal(classifyPrisma(unverified).category, 'SCHEMA_MATCH', `default TLS with channel binding: ${show(unverified)}`);

    // What the production checker runs.
    const verified = rawSchemaDiff(root, empty, tlsUrl(neon), { verifyTls: true });
    const outcome = classifyPrisma(verified);
    console.log(`verified TLS, ${trusted ? 'trusted' : 'untrusted'} certificate: ${JSON.stringify(outcome)}`);
    if (trusted) assert.equal(outcome.category, 'SCHEMA_MATCH', `verified TLS, trusted CA: ${show(verified)}`);
    else assert.equal(outcome.category, 'CONNECTION_ERROR', `verified TLS must refuse an untrusted certificate: ${show(verified)}`);

    // Without TLS there is nothing to bind to: a named authentication refusal.
    const unbound = rawSchemaDiff(root, empty, tlsUrl({ sslmode: 'disable', channel_binding: 'require' }));
    assert.deepEqual(classifyPrisma(unbound), { category: 'AUTHENTICATION_ERROR', prismaCode: undefined, reason: 'channel-binding' }, show(unbound));
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});
