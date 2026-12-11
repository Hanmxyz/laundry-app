#!/usr/bin/env bash
# Apply the pickup-time migration (20261212110000_order_pickup_time) to laundry_db
# and record it in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# This migration adds ONE nullable header column:
#   `orders.pickup_time` TIME NULL — the exact hour promised (e.g. 15:30)
# It completes the pickup schedule already carried by `pickup_date` and
# `pickup_slot`, so the nota can print `Diambil : 12 Des, Sore 15:30`.
# NULL means the shop promised a window but no hour, which is what every row
# written before this migration carries. Nothing is backfilled.
#
# IDEMPOTENT BY CONSTRUCTION: the SQL file is split into statements and each
# `ADD COLUMN` is skipped when information_schema already reports that column.
# Re-running this script is therefore a NO-OP that exits 0 — unlike a bare
# second `ADD COLUMN`, which is a hard MySQL error.
#
# Usage: bash scripts/migrations/apply-20261212110000-order-pickup-time.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261212110000_order_pickup_time"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: orders and its pickup pair must exist ===
"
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

  // The hour is a refinement on the schedule, so the schedule must be there.
  for (const required of ['pickup_date', 'pickup_slot']) {
    if (!present.has(required)) {
      console.log(`  orders.${required}  MISSING — apply 20261212100000_order_pickup_schedule first`);
      problems++;
    } else {
      console.log(`  orders.${required}  present, OK`);
    }
  }

  if (present.has('pickup_time')) {
    console.log('  orders.pickup_time  already present — this statement will be skipped');
  } else {
    console.log('  orders.pickup_time  absent, OK to add');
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
# The heredoc is QUOTED and the migration name travels as an env var: an
# unquoted heredoc would eat the backslashes in the regexes below.
MIGRATION="$MIGRATION" node <<'NODE'
require('dotenv').config({ quiet: true });
const fs = require('fs');
const mariadb = require('mariadb');

const SQL_FILE = `prisma/migrations/${process.env.MIGRATION}/migration.sql`;

const url = new URL(process.env.DATABASE_URL);
const dbName = url.pathname.replace(/^\//, '');

/** Statements of the SQL file, comments stripped, blanks dropped. */
function statements(sql) {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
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
    const target = /ADD COLUMN `([a-z_]+)`/i.exec(statement);
    if (target && present.has(target[1])) {
      console.log('  skip: orders.' + target[1] + ' already exists');
      skipped++;
      continue;
    }
    await conn.query(statement);
    console.log('  applied: ' + statement.replace(/\s+/g, ' ').slice(0, 110));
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
echo "=== post-check: pickup_time exists, TIME, nullable, no default, right after pickup_slot ==="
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
    "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, ORDINAL_POSITION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders' AND COLUMN_NAME IN ('pickup_date','pickup_slot','pickup_time') ORDER BY ORDINAL_POSITION",
    [dbName]
  );

  const byName = new Map(rows.map((r) => [r.COLUMN_NAME, r]));
  let problems = 0;

  const time = byName.get('pickup_time');
  if (!time) {
    console.log('  orders.pickup_time  MISSING after the DDL');
    problems++;
  } else {
    if (String(time.COLUMN_TYPE).toLowerCase() !== 'time') {
      console.log(`  pickup_time.COLUMN_TYPE is ${time.COLUMN_TYPE}, expected time`);
      problems++;
    }
    if (time.IS_NULLABLE !== 'YES') {
      console.log(`  pickup_time.IS_NULLABLE is ${time.IS_NULLABLE}, expected YES`);
      problems++;
    }
    if (time.COLUMN_DEFAULT !== null) {
      console.log(`  pickup_time.COLUMN_DEFAULT is ${time.COLUMN_DEFAULT}, expected NULL`);
      problems++;
    }
    const slot = byName.get('pickup_slot');
    if (!slot) {
      console.log('  pickup_slot is missing, cannot check the position of pickup_time');
      problems++;
    } else if (time.ORDINAL_POSITION !== slot.ORDINAL_POSITION + 1) {
      console.log(
        `  pickup_time.ORDINAL_POSITION is ${time.ORDINAL_POSITION}, expected right after pickup_slot (${slot.ORDINAL_POSITION})`
      );
      problems++;
    }
    if (problems === 0) console.log('  orders.pickup_time time NULL, no default, after pickup_slot — OK');
  }

  const withoutHour = await conn.query(
    'SELECT COUNT(*) AS n FROM orders WHERE pickup_date IS NOT NULL AND pickup_time IS NULL'
  );
  const withHour = await conn.query(
    'SELECT COUNT(*) AS n FROM orders WHERE pickup_time IS NOT NULL'
  );
  console.log('  scheduled notas with no exact hour: ' + withoutHour[0].n);
  console.log('  notas carrying an exact hour: ' + withHour[0].n);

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
    ['20261212110000_order_pickup_time']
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
