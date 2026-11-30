#!/usr/bin/env bash
# Apply the Wave 3 void_requests + expenses migration
# (20261130150000_void_expenses) to laundry_db and record it in Prisma's
# `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# GUARDRAIL: the pre-flight REFUSES to re-apply: void_requests / expenses must
# NOT exist yet and orders must NOT carry the voided_at column.
#
# Usage: bash scripts/migrations/apply-20261130150000-void-expenses.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261130150000_void_expenses"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: void_requests/expenses must NOT exist, orders.voided_at must NOT exist ==="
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
  for (const t of ['void_requests', 'expenses']) {
    if (existing.has(t)) {
      console.log(`  ${t}  ALREADY EXISTS — refusing to re-apply`);
      problems++;
    } else {
      console.log(`  ${t}  absent, OK`);
    }
  }

  const cols = await conn.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders' AND COLUMN_NAME IN ('voided_at','void_request_id')`,
    [dbName]
  );
  if (cols.length > 0) {
    console.log('  orders already carries: ' + cols.map((c) => c.c).join(', ') + ' — refusing to re-apply');
    problems++;
  } else {
    console.log('  orders.voided_at/void_request_id absent, OK');
  }

  // Sanity: orders and users must exist for the FKs to compile.
  for (const t of ['orders', 'users', 'branches']) {
    if (!existing.has(t)) {
      console.log(`  ${t}  MISSING — apply the earlier migrations first`);
      problems++;
    }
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
  console.log('  DDL applied');
  await conn.end();
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
NODE

echo
echo "=== post-check: tables exist, orders columns added, branch_id indexed ==="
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
  for (const t of ['void_requests', 'expenses']) {
    if (existing.has(t)) {
      console.log(`  ${t}  present, OK`);
    } else {
      console.log(`  ${t}  MISSING`);
      problems++;
    }
  }

  const cols = await conn.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders' AND COLUMN_NAME IN ('voided_at','void_request_id')`,
    [dbName]
  );
  const colSet = new Set(cols.map((c) => c.c));
  for (const c of ['voided_at', 'void_request_id']) {
    if (colSet.has(c)) {
      console.log(`  orders.${c}  present, OK`);
    } else {
      console.log(`  orders.${c}  MISSING`);
      problems++;
    }
  }

  for (const t of ['void_requests', 'expenses']) {
    const idx = await conn.query(
      `SELECT INDEX_NAME AS i, COLUMN_NAME AS c, SEQ_IN_INDEX AS s
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = 'branch_id'
       ORDER BY SEQ_IN_INDEX`,
      [dbName, t]
    );
    if (idx.length > 0) {
      console.log(`  ${t}.branch_id indexed (${idx[0].i}), OK`);
    } else {
      console.log(`  ${t}.branch_id NOT indexed`);
      problems++;
    }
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
