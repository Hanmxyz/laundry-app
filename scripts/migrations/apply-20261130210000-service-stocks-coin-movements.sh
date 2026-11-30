#!/usr/bin/env bash
# Apply the Wave 5 migration (20261130210000_service_stocks_coin_movements)
# to laundry_db and record it in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# GUARDRAIL: the pre-flight REFUSES to re-apply: coin_movements must NOT exist
# yet and `products` must still be there to be retired; order_items must still
# have product_id.
#
# Usage: bash scripts/migrations/apply-20261130210000-service-stocks-coin-movements.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261130210000_service_stocks_coin_movements"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: coin_movements must NOT exist; products must still exist ==="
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
  if (existing.has('coin_movements')) {
    console.log('  coin_movements  ALREADY EXISTS — refusing to re-apply');
    problems++;
  } else {
    console.log('  coin_movements  absent, OK');
  }

  for (const t of ['products', 'branch_stocks', 'stock_movements', 'order_items', 'services']) {
    if (!existing.has(t)) {
      console.log(`  ${t}  MISSING — apply the earlier migrations first`);
      problems++;
    }
  }

  const cols = await conn.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'order_items'`,
    [dbName]
  );
  const colSet = new Set(cols.map((r) => r.c));
  if (!colSet.has('product_id')) {
    console.log('  order_items.product_id  already gone — refusing to re-apply');
    problems++;
  } else {
    console.log('  order_items.product_id  present, OK');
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
echo "=== post-check: coin_movements present, products gone, service FKs in place ==="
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
  const existing = new Set(tables.map((r) => r.t));

  if (existing.has('coin_movements')) console.log('  coin_movements  present, OK');
  else { console.log('  coin_movements  MISSING'); problems++; }

  if (!existing.has('products')) console.log('  products  dropped, OK');
  else { console.log('  products  STILL PRESENT'); problems++; }

  const cols = await conn.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'order_items'`,
    [dbName]
  );
  const colSet = new Set(cols.map((r) => r.c));
  if (!colSet.has('product_id')) console.log('  order_items.product_id  dropped, OK');
  else { console.log('  order_items.product_id  STILL PRESENT'); problems++; }

  const scols = await conn.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'branch_stocks'`,
    [dbName]
  );
  if (new Set(scols.map((r) => r.c)).has('service_id'))
    console.log('  branch_stocks.service_id  present, OK');
  else { console.log('  branch_stocks.service_id  MISSING'); problems++; }

  const idx = await conn.query(
    `SELECT INDEX_NAME AS i FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'coin_movements' AND COLUMN_NAME = 'branch_id'`,
    [dbName]
  );
  if (idx.length > 0) console.log(`  coin_movements.branch_id indexed (${idx[0].i}), OK`);
  else { console.log('  coin_movements.branch_id NOT indexed'); problems++; }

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
