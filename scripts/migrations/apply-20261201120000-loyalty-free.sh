#!/usr/bin/env bash
# Apply the Wave 7 loyalty free transactions migration
# (20261201120000_loyalty_free) to laundry_db and record it in Prisma's
# `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# GUARDRAIL: the pre-flight REFUSES to re-apply: `loyalty_settings` must not
# exist yet and `orders.is_free` must not exist yet, and `users` must already
# exist for the FK.
#
# Usage: bash scripts/migrations/apply-20261201120000-loyalty-free.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261201120000_loyalty_free"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: loyalty_settings must NOT exist, orders.is_free must NOT exist ==="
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
  if (existing.has('loyalty_settings')) {
    console.log('  loyalty_settings  ALREADY EXISTS — refusing to re-apply');
    problems++;
  } else {
    console.log('  loyalty_settings  absent, OK');
  }

  const cols = await conn.query(
    "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders'",
    [dbName]
  );
  const colNames = new Set(cols.map((r) => r.c));
  if (colNames.has('is_free')) {
    console.log('  orders.is_free  ALREADY EXISTS — refusing to re-apply');
    problems++;
  } else {
    console.log('  orders.is_free  absent, OK');
  }

  // Sanity: the FK target must exist for the DDL to compile.
  if (!existing.has('users')) {
    console.log('  users  MISSING — apply the earlier migrations first');
    problems++;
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
echo "=== post-check: table + column exist, singleton row present ==="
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

  const tables = await conn.query(
    'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
    [dbName]
  );
  const existing = new Set(tables.map((r) => r.t));
  if (existing.has('loyalty_settings')) {
    console.log('  loyalty_settings  present, OK');
  } else {
    console.log('  loyalty_settings  MISSING');
    problems++;
  }

  const cols = await conn.query(
    "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders'",
    [dbName]
  );
  const colNames = new Set(cols.map((r) => r.c));
  if (colNames.has('is_free')) {
    console.log('  orders.is_free  present, OK');
  } else {
    console.log('  orders.is_free  MISSING');
    problems++;
  }

  // NOTE: this heredoc is UNQUOTED (it interpolates SQL_FILE / dbName above),
  // so every OTHER `${...}` must be shell-safe. The row count is therefore read
  // into a plain local before the template line, never inline in a `${}`.
  const settingsRows = await conn.query('SELECT COUNT(*) AS n FROM loyalty_settings');
  const settingsCount = Number(settingsRows[0].n);
  if (settingsCount === 1) {
    console.log('  loyalty_settings singleton row present, OK');
  } else {
    console.log(`  loyalty_settings has ${settingsCount} rows — expected exactly 1`);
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
