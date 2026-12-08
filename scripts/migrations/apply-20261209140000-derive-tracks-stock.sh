#!/usr/bin/env bash
# Apply the derived-tracks_stock migration (20261209140000_derive_tracks_stock)
# to laundry_db and record it in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL/DML is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# This migration is pure DML (two UPDATEs): `services.tracks_stock` is
# normalized so every category-ITEM row is tracked and every non-ITEM row is
# not — the value the API now derives from the category on every write.
#
# GUARDRAIL: the pre-flight REFUSES to run before `services` exists, and the
# post-check asserts NO row disagrees with its category afterwards.
#
# Usage: bash scripts/migrations/apply-20261209140000-derive-tracks-stock.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261209140000_derive_tracks_stock"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: services must exist (with tracks_stock + category) ==="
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
  if (!existing.has('services')) {
    console.log('  services  MISSING — apply the earlier migrations first');
    problems++;
  } else {
    console.log('  services  present, OK');
  }

  const cols = await conn.query(
    "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'services'",
    [dbName]
  );
  const colNames = new Set(cols.map((r) => r.c));
  for (const needed of ['tracks_stock', 'category']) {
    if (colNames.has(needed)) {
      console.log('  services.' + needed + '  present, OK');
    } else {
      console.log('  services.' + needed + '  MISSING');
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
  console.log('  DML applied');
  await conn.end();
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
NODE

echo
echo "=== post-check: every row agrees with its category ==="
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

  const rows = await conn.query(
    "SELECT category, tracks_stock, COUNT(*) AS n FROM services GROUP BY category, tracks_stock ORDER BY category, tracks_stock"
  );
  let problems = 0;
  for (const row of rows) {
    const ok = (row.category === 'ITEM') === (Number(row.tracks_stock) === 1);
    const label = 'category ' + row.category + ', tracks_stock ' + row.tracks_stock + ' -> ' + row.n + ' row(s)';
    if (ok) {
      console.log('  ' + label + ', OK');
    } else {
      console.log('  ' + label + ' — DISAGREES with category');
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
