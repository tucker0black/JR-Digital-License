#!/usr/bin/env node
/**
 * Runs the PayWay concurrency tests against an explicitly isolated PostgreSQL
 * database. It does not create or drop databases — create an empty `jr_test`
 * database once, then point TEST_DATABASE_URL at it.
 *
 * Safety model:
 *  - It refuses to run unless an explicit TEST_DATABASE_URL is supplied.
 *  - It refuses to run if TEST_DATABASE_URL equals DATABASE_URL (production).
 *  - The target database name must contain test/ci/scratch/tmp.
 *  - Migrations and tests run with DATABASE_URL overridden to TEST_DATABASE_URL,
 *    so the production database named in the real DATABASE_URL is never opened.
 *
 * Usage (PowerShell / cmd):
 *   set TEST_DATABASE_URL=postgresql://jr:pw@localhost:5432/jr_test?schema=public
 *   node scripts/run-concurrency-tests.mjs
 */

import { spawnSync } from 'node:child_process';

const TEST_URL = process.env.TEST_DATABASE_URL?.trim();

function fail(message) {
  console.error(`\n[concurrency] REFUSED — ${message}\n`);
  process.exit(1);
}

if (!TEST_URL) {
  fail('TEST_DATABASE_URL is not set. Point it at a disposable PostgreSQL database.');
}

const productionUrl = process.env.DATABASE_URL?.trim();
if (productionUrl && productionUrl === TEST_URL) {
  fail('TEST_DATABASE_URL is identical to DATABASE_URL. Refusing to run destructive tests against production.');
}

let parsed;
try {
  parsed = new URL(TEST_URL);
} catch {
  fail('TEST_DATABASE_URL is not a valid PostgreSQL URL.');
}

const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
if (!database) {
  fail('TEST_DATABASE_URL does not name a database in its path.');
}
if (!/(test|ci|scratch|tmp)/i.test(database)) {
  fail(`Database "${database}" does not look disposable. Name it with test/ci/scratch/tmp.`);
}
if (/^(production|prod|live)$/i.test(database)) {
  fail(`Database "${database}" is explicitly named as production.`);
}

const redacted = `${parsed.protocol}//${parsed.username ? '***@' : ''}${parsed.host}/${database}`;
console.info(`[concurrency] target: ${redacted}`);

const schema = 'apps/api/prisma/schema.prisma';

console.info('[concurrency] applying migrations to the isolated database...');
const migrate = spawnSync(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['prisma', 'migrate', 'deploy', '--schema', schema],
  { stdio: 'inherit', env: { ...process.env, DATABASE_URL: TEST_URL } }
);

if (migrate.status !== 0) {
  fail('prisma migrate deploy failed. The database may be unreachable — check the URL and that PostgreSQL is running.');
}

console.info('[concurrency] running the PayWay concurrency suite...');
const test = spawnSync(
  process.execPath,
  ['node_modules/vitest/vitest.mjs', 'run',
    'apps/api/src/services/payment/payway-concurrency.integration.test.ts'],
  { stdio: 'inherit', env: { ...process.env, DATABASE_URL: TEST_URL, TEST_DATABASE_URL: TEST_URL } }
);

process.exit(test.status ?? 1);
