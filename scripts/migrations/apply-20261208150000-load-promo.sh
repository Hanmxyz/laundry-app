#!/usr/bin/env bash
# Apply the Wave 13 LOAD promo migration (20261208150000_load_promo) to
# laundry_db and record it in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# GUARDRAIL: the pre-flight REFUSES to re-apply: `load_promo_settings` must not
# exist yet and `order_items.gross_amount` must not exist yet, and `users` +
# `order_items` must already exist (the FK target and the ALTER target).
#
# Usage: bash scripts/migrations/apply-20261208150000-load-promo.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261208150000_load_promo"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: load_promo_settings must NOT exist, order_items.gross_amount must NOT exist ==="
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
  if (existing.has('load_promo_settings')) {
    console.log('  load_promo_settings  ALREADY EXISTS — refusing to re-apply');
    problems++;
  } else {
    console.log('  load_promo_settings  absent, OK');
  }

  const cols = await conn.query(
    "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'order_items'",
    [dbName]
  );
  const colNames = new Set(cols.map((r) => r.c));
  if (colNames.has('gross_amount')) {
    console.log('  order_items.gross_amount  ALREADY EXISTS — refusing to re-apply');
    problems++;
  } else {
    console.log('  order_items.gross_amount  absent, OK');
  }

  // Sanity: the FK target and the ALTER target must exist for the DDL to compile.
  if (!existing.has('users')) {
    console.log('  users  MISSING — apply the earlier migrations first');
    problems++;
  }
  if (!existing.has('order_items')) {
    console.log('  order_items  MISSING — apply the earlier migrations first');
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
echo "=== post-check: table + columns exist, singleton row present and DISABLED ==="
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
  if (existing.has('load_promo_settings')) {
    console.log('  load_promo_settings  present, OK');
  } else {
    console.log('  load_promo_settings  MISSING');
    problems++;
  }

  const cols = await conn.query(
    "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'order_items'",
    [dbName]
  );
  const colNames = new Set(cols.map((r) => r.c));
  for (const needed of ['gross_amount', 'discount_amount', 'discount_label']) {
    if (colNames.has(needed)) {
      console.log('  order_items.' + needed + '  present, OK');
    } else {
      console.log('  order_items.' + needed + '  MISSING');
      problems++;
    }
  }

  // NOTE: this heredoc is UNQUOTED (it interpolates dbName above), so every
  // other shell substitution must be shell-safe. Row values are therefore read
  // into plain locals before any template line.
  const settingsRows = await conn.query(
    'SELECT COUNT(*) AS n, MIN(is_active) AS active, MIN(paid_loads_before) AS threshold, MIN(reward_amount) AS reward FROM load_promo_settings'
  );
  const settingsCount = Number(settingsRows[0].n);
  const active = Number(settingsRows[0].active);
  const before = Number(settingsRows[0].threshold);
  const reward = String(settingsRows[0].reward);
  if (settingsCount === 1) {
    console.log('  load_promo_settings singleton row present, OK');
  } else {
    console.log('  load_promo_settings has ' + settingsCount + ' rows — expected exactly 1');
    problems++;
  }
  if (active === 0) {
    console.log('  is_active = 0 (feature OFF until the owner enables it), OK');
  } else {
    console.log('  is_active = ' + active + ' — a fresh migration must ship the promo DISABLED');
    problems++;
  }
  console.log('  seeded threshold = ' + before + ' paid loads, reward = ' + reward);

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
