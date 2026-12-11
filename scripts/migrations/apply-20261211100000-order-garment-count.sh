#!/usr/bin/env bash
# Apply the order garment-count migration (20261211100000_order_garment_count)
# to laundry_db and record it in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# This migration adds ONE header column: `orders.garment_count` INT UNSIGNED
# NOT NULL DEFAULT 0 — the number of clothing pieces the cashier counted at
# receipt, snapshotted on the nota and summed in the reports. Existing rows
# backfill to 0 ("not counted").
#
# GUARDRAIL: the pre-flight REFUSES to run before `orders` exists, and REFUSES
# to re-apply when `garment_count` is already there — a second ADD COLUMN of
# the same name is a hard MySQL error, not an idempotent no-op.
#
# Usage: bash scripts/migrations/apply-20261211100000-order-garment-count.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261211100000_order_garment_count"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: orders must exist, garment_count must NOT ==="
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

  let problems = 0;

  const tables = await conn.query(
    'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
    [dbName]
  );
  if (!new Set(tables.map((r) => r.t)).has('orders')) {
    console.log('  orders  MISSING — apply the earlier migrations first');
    problems++;
  } else {
    console.log('  orders  present, OK');
  }

  const cols = await conn.query(
    "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders'",
    [dbName]
  );
  if (new Set(cols.map((r) => r.c)).has('garment_count')) {
    console.log('  orders.garment_count  ALREADY EXISTS — refusing to re-apply');
    problems++;
  } else {
    console.log('  orders.garment_count  absent, OK to add');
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
echo "=== post-check: the column exists with the right shape and default ==="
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

  const cols = await conn.query(
    "SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'garment_count'",
    [dbName]
  );

  let problems = 0;
  if (cols.length === 0) {
    console.log('  orders.garment_count  MISSING after the DDL');
    problems++;
  } else {
    const col = cols[0];
    if (col.COLUMN_TYPE !== 'int unsigned') {
      console.log('  COLUMN_TYPE is ' + col.COLUMN_TYPE + ', expected int unsigned');
      problems++;
    }
    if (col.IS_NULLABLE !== 'NO') {
      console.log('  IS_NULLABLE is ' + col.IS_NULLABLE + ', expected NO');
      problems++;
    }
    if (String(col.COLUMN_DEFAULT) !== '0') {
      console.log('  COLUMN_DEFAULT is ' + col.COLUMN_DEFAULT + ', expected 0');
      problems++;
    }
    if (problems === 0) console.log('  orders.garment_count int unsigned NOT NULL DEFAULT 0, OK');
  }

  const notCounted = await conn.query(
    'SELECT COUNT(*) AS n FROM orders WHERE garment_count = 0'
  );
  console.log('  rows backfilled to 0 (not counted): ' + notCounted[0].n);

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
