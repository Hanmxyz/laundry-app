#!/usr/bin/env bash
# Apply the Wave 2 shift_templates_live migration
# (20261130120000_shift_templates_live) to laundry_db and record it in Prisma's
# `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# GUARDRAIL: the pre-flight asserts shift_sessions/stock_opname_lines are still
# PRESENT and the orders/payments FKs still point at shift_sessions. A second
# run therefore FAILS LOUDLY instead of half-applying.
#
# WARNING: this migration TRUNCATES orders, order_items and payments. Only run
# it against a disposable dev database.
#
# Usage: bash scripts/migrations/apply-20261130120000-shift-templates-live.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261130120000_shift_templates_live"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: legacy shift tables must be PRESENT, FKs still on shift_sessions ==="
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
  const existingTables = new Set(tables.map((r) => r.t));

  let problems = 0;

  for (const t of ['shift_sessions', 'stock_opname_lines', 'shift_templates']) {
    if (existingTables.has(t)) {
      console.log(`  ${t}  present, OK`);
    } else if (t === 'shift_templates') {
      console.log(`  ${t}  MISSING — apply 20261130090000_android_alignment first`);
      problems++;
    } else {
      console.log(`  ${t}  MISSING — migration already applied? Refusing to re-apply`);
      problems++;
    }
  }

  const fks = await conn.query(
    `SELECT CONSTRAINT_NAME AS c, REFERENCED_TABLE_NAME AS r
     FROM information_schema.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('orders','payments')
       AND COLUMN_NAME = 'shift_id' AND REFERENCED_TABLE_NAME IS NOT NULL`,
    [dbName]
  );
  for (const fk of fks) {
    if (fk.r === 'shift_templates') {
      console.log(`  ${fk.c}  already points at shift_templates — refusing to re-apply`);
      problems++;
    } else {
      console.log(`  ${fk.c}  -> ${fk.r}, will be re-pointed`);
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
echo "=== post-check: legacy tables gone, FKs on shift_templates, orders.code widened ==="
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
  const existingTables = new Set(tables.map((r) => r.t));

  let problems = 0;

  for (const t of ['shift_sessions', 'stock_opname_lines']) {
    if (existingTables.has(t)) {
      console.log(`  ${t}  STILL EXISTS`);
      problems++;
    } else {
      console.log(`  ${t}  dropped, OK`);
    }
  }

  const fks = await conn.query(
    `SELECT CONSTRAINT_NAME AS c, REFERENCED_TABLE_NAME AS r
     FROM information_schema.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('orders','payments')
       AND COLUMN_NAME = 'shift_id' AND REFERENCED_TABLE_NAME IS NOT NULL`,
    [dbName]
  );
  const expected = new Set(['orders_shift_id_fkey', 'payments_shift_id_fkey']);
  for (const fk of fks) {
    if (fk.r === 'shift_templates' && expected.has(fk.c)) {
      console.log(`  ${fk.c}  -> shift_templates, OK`);
      expected.delete(fk.c);
    } else {
      console.log(`  ${fk.c}  -> ${fk.r}, UNEXPECTED`);
      problems++;
    }
  }
  for (const c of expected) {
    console.log(`  ${c}  MISSING`);
    problems++;
  }

  const col = await conn.query(
    `SELECT CHARACTER_MAXIMUM_LENGTH AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'code'`,
    [dbName]
  );
  if (col.length && Number(col[0].n) === 32) {
    console.log('  orders.code VARCHAR(32), OK');
  } else {
    console.log('  orders.code width wrong: ' + JSON.stringify(col));
    problems++;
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
