#!/usr/bin/env bash
# Apply the order pickup-schedule migration (20261212100000_order_pickup_schedule)
# to laundry_db and record it in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# This migration adds TWO nullable header columns:
#   `orders.pickup_date` DATE NULL                 — the promised pickup day
#   `orders.pickup_slot` ENUM('PAGI','SORE','MALAM') NULL — the promised window
# Both are printed on the nota. NULL/NULL means "no schedule agreed", so every
# row written before this migration keeps NULL and nothing is backfilled.
#
# IDEMPOTENT BY CONSTRUCTION: the SQL file is split into statements and each
# `ADD COLUMN` is skipped when information_schema already reports that column.
# Re-running this script is therefore a NO-OP that exits 0 — unlike a bare
# second `ADD COLUMN`, which is a hard MySQL error.
#
# Usage: bash scripts/migrations/apply-20261212100000-order-pickup-schedule.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261212100000_order_pickup_schedule"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: orders must exist, report which pickup columns are present ==="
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
  const present = new Set(cols.map((r) => r.c));
  for (const name of ['pickup_date', 'pickup_slot']) {
    if (present.has(name)) {
      console.log(`  orders.${name}  already present — this statement will be skipped`);
    } else {
      console.log(`  orders.${name}  absent, OK to add`);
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
echo "=== applying ${MIGRATION} (per-statement, idempotent) ==="
node <<NODE
require('dotenv').config({ quiet: true });
const fs = require('fs');
const mariadb = require('mariadb');

const SQL_FILE = 'prisma/migrations/${MIGRATION}/migration.sql';

const url = new URL(process.env.DATABASE_URL);
const dbName = url.pathname.replace(/^\\//, '');

/** Statements of the SQL file, comments stripped, blanks dropped. */
function statements(sql) {
  return sql
    .split('\\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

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

  const cols = await conn.query(
    "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders'",
    [dbName]
  );
  const present = new Set(cols.map((r) => r.c));

  let applied = 0;
  let skipped = 0;

  for (const statement of statements(fs.readFileSync(SQL_FILE, 'utf8'))) {
    const target = /ADD COLUMN \`([a-z_]+)\`/i.exec(statement);
    if (target && present.has(target[1])) {
      console.log('  skip: orders.' + target[1] + ' already exists');
      skipped++;
      continue;
    }
    await conn.query(statement);
    console.log('  applied: ' + statement.replace(/\\s+/g, ' ').slice(0, 110));
    applied++;
  }

  await conn.end();
  console.log('  ' + applied + ' statement(s) applied, ' + skipped + ' skipped.');
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
NODE

echo
echo "=== post-check: both columns exist, nullable, no default, in the right order ==="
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
    "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, ORDINAL_POSITION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders' AND COLUMN_NAME IN ('garment_count','pickup_date','pickup_slot') ORDER BY ORDINAL_POSITION",
    [dbName]
  );

  const byName = new Map(rows.map((r) => [r.COLUMN_NAME, r]));
  let problems = 0;

  const expect = (name, type, after) => {
    const col = byName.get(name);
    if (!col) {
      console.log(`  orders.${name}  MISSING after the DDL`);
      problems++;
      return;
    }
    if (String(col.COLUMN_TYPE).toLowerCase() !== type) {
      console.log(`  ${name}.COLUMN_TYPE is ${col.COLUMN_TYPE}, expected ${type}`);
      problems++;
    }
    if (col.IS_NULLABLE !== 'YES') {
      console.log(`  ${name}.IS_NULLABLE is ${col.IS_NULLABLE}, expected YES`);
      problems++;
    }
    if (col.COLUMN_DEFAULT !== null) {
      console.log(`  ${name}.COLUMN_DEFAULT is ${col.COLUMN_DEFAULT}, expected NULL`);
      problems++;
    }
    const previous = byName.get(after);
    if (!previous) {
      console.log(`  ${after} is missing, cannot check the position of ${name}`);
      problems++;
    } else if (col.ORDINAL_POSITION !== previous.ORDINAL_POSITION + 1) {
      console.log(
        `  ${name}.ORDINAL_POSITION is ${col.ORDINAL_POSITION}, expected right after ${after} (${previous.ORDINAL_POSITION})`
      );
      problems++;
    }
    if (problems === 0) console.log(`  orders.${name} ${type} NULL, no default, after ${after} — OK`);
  };

  expect('pickup_date', 'date', 'garment_count');
  expect('pickup_slot', "enum('pagi','sore','malam')", 'pickup_date');

  const unscheduled = await conn.query(
    'SELECT COUNT(*) AS n FROM orders WHERE pickup_date IS NULL AND pickup_slot IS NULL'
  );
  console.log('  rows with no schedule agreed (both NULL): ' + unscheduled[0].n);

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
echo "=== record migration as applied in Prisma history (no-op when already there) ==="
RECORDED=$(node <<'NODE'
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
    "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = '_prisma_migrations'",
    [dbName]
  );
  if (tables.length === 0) {
    await conn.end();
    console.log('no-history-table');
    return;
  }

  const rows = await conn.query(
    'SELECT migration_name AS m FROM _prisma_migrations WHERE migration_name = ?',
    ['20261212100000_order_pickup_schedule']
  );
  await conn.end();
  console.log(rows.length > 0 ? 'yes' : 'no');
})().catch((e) => {
  console.error(e.message);
  console.log('unknown');
});
NODE
)

if [ "$RECORDED" = "yes" ]; then
  echo "  already recorded in _prisma_migrations, nothing to do"
elif [ "$RECORDED" = "no" ]; then
  npx prisma migrate resolve --applied "${MIGRATION}" 2>&1 | tail -5
else
  echo "  _prisma_migrations not readable (${RECORDED}) — skipping the history write"
fi

echo
echo "DONE: ${MIGRATION} applied (idempotent)."
