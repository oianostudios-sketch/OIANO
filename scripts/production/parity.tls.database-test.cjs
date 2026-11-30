'use strict';

// Neon requires TLS and its connection strings carry channel_binding=require.
// node-postgres ignores that parameter, but Prisma's engine enforces it, so the
// checker's read-only safeguards can pass on a URL Prisma then refuses. Prove,
// on a disposable TLS + SCRAM server, how the trusted Prisma behaves with it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { rawSchemaDiff, classifyPrisma } = require('./common.cjs');

const root = path.resolve(__dirname, '../..');

function tlsUrl(params) {
  const url = new URL(process.env.TLS_DATABASE_URL || 'invalid:');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname), 'Only disposable local databases may be tested');
  assert.match(url.pathname, /(?:_|\/)test(?:_|$)/);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.href;
}

test('Prisma completes SCRAM channel binding over TLS, and its refusal is classified', { timeout: 300000 }, () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'oiano-tls-test-'));
  try {
    // An empty database matches a schema with no models: exit 0 needs only a
    // successful authenticated introspection.
    const empty = path.join(folder, 'empty.prisma');
    fs.writeFileSync(empty, 'datasource db {\n  provider = "postgresql"\n  url      = env("DATABASE_URL")\n}\n');
    const show = r => `status ${r.status}, signal ${r.signal}, error ${r.error?.code}\nstderr:\n${r.stderr}`;

    const plain = rawSchemaDiff(root, empty, tlsUrl({ sslmode: 'require' }));
    assert.equal(plain.status, 0, `TLS without channel binding: ${show(plain)}`);

    const bound = rawSchemaDiff(root, empty, tlsUrl({ sslmode: 'require', channel_binding: 'require' }));
    console.log(`channel_binding=require over TLS: ${JSON.stringify(classifyPrisma(bound))}`);
    assert.equal(bound.status, 0, `TLS with channel_binding=require: ${show(bound)}`);

    // Without TLS there is nothing to bind to: a named authentication refusal.
    const unbound = rawSchemaDiff(root, empty, tlsUrl({ sslmode: 'disable', channel_binding: 'require' }));
    assert.deepEqual(classifyPrisma(unbound), { category: 'AUTHENTICATION_ERROR', prismaCode: undefined, reason: 'channel-binding' }, show(unbound));
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});
