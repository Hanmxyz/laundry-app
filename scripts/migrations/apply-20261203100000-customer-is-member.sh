#!/usr/bin/env bash
# Apply the customer member flag migration (20261203100000_customer_is_member)
# to laundry_db and record it in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# GUARDRAIL: the pre-flight REFUSES to re-apply: `customers.is_member` must
# not exist yet, and the `customers` table must already exist (the backfill
# updates every row of it).
#
# Usage: bash scripts/migrations/apply-20261203100000-customer-is-member.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261203100000_customer_is_member"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: customers.is_member must NOT exist, customers must exist ==="
node <<'NODE'
require('dotenv').config({ quiet: true });
const mariadb = require('mariadb');

const url = new URL(process.env.DATABASE_URL);
const dbName = url.pathname.replace(/^\//, '');

(async () => {
  const conn = await mariadb.createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: dbName,
    allowPublicKeyRetrieval: true,
  });

  const tables = await conn.query(
    'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
    [dbName]
  );
  const existing = new Set(tables.map((r) => r.t));

  let problems = 0;

  if (!existing.has('customers')) {
    console.log('  customers  MISSING — apply the earlier migrations first');
    problems++;
  } else {
    console.log('  customers  present, OK');
  }

  const cols = await conn.query(
    "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'customers'",
    [dbName]
  );
  const colNames = new Set(cols.map((r) => r.c));
  if (colNames.has('is_member')) {
    console.log('  customers.is_member  ALREADY EXISTS — refusing to re-apply');
    problems++;
  } else {
    console.log('  customers.is_member  absent, OK');
  }

  await conn.end();

  if (problems > 0) {
    console.error('');
    console.error('FAIL: ' + problems + ' pre-flight problem(s) — nothing was changed.');
    process.exit(1);
  }
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
NODE

echo
echo "=== applying ${MIGRATION} ==="
node <<NODE
require('dotenv').config({ quiet: true });
const fs = require('fs');
const mariadb = require('mariadb');

const SQL_FILE = 'prisma/migrations/${MIGRATION}/migration.sql';

const url = new URL(process.env.DATABASE_URL);
const dbName = url.pathname.replace(/^\//, '');

(async () => {
  const conn = await mariadb.createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: dbName,
    allowPublicKeyRetrieval: true,
    multipleStatements: true,
  });

  const sql = fs.readFileSync(SQL_FILE, 'utf8');
  await conn.query(sql);
  console.log('  DDL + backfill applied');
  await conn.end();
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
NODE

echo
echo "=== post-check: customers.is_member exists and existing rows are members ==="
node <<NODE
require('dotenv').config({ quiet: true });
const mariadb = require('mariadb');

const url = new URL(process.env.DATABASE_URL);
const dbName = url.pathname.replace(/^\//, '');

(async () => {
  const conn = await mariadb.createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: dbName,
    allowPublicKeyRetrieval: true,
  });

  let problems = 0;

  const cols = await conn.query(
    "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'customers'",
    [dbName]
  );
  const colNames = new Set(cols.map((r) => r.c));
  if (colNames.has('is_member')) {
    console.log('  customers.is_member  present, OK');
  } else {
    console.log('  customers.is_member  MISSING');
    problems++;
  }

  const nonMembers = await conn.query(
    'SELECT COUNT(*) AS n FROM customers WHERE is_member = 0 AND created_at < NOW() - INTERVAL 1 MINUTE'
  );
  // The backfill marks every pre-existing row a member; rows younger than one
  // minute may legitimately be new non-members, so only OLDER rows count.
  const stale = Number(nonMembers[0].n);
  if (stale > 0) {
    console.log('  pre-existing non-member rows  ' + stale + ' (backfill did not run?)');
    problems++;
  } else {
    console.log('  pre-existing rows are all members, OK');
  }

  await conn.end();

  if (problems > 0) {
    console.error('');
    console.error('FAIL: ' + problems + ' post-check problem(s).');
    process.exit(1);
  }
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
NODE

echo
echo "=== record migration as applied in Prisma history ==="
npx prisma migrate resolve --applied "${MIGRATION}" 2>&1 | tail -5

echo
echo "DONE: ${MIGRATION} applied and recorded."
