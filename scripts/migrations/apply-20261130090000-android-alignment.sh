#!/usr/bin/env bash
# Apply the Wave 1 Android alignment migration (20261130090000_android_alignment)
# to laundry_db and record it in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. There is no baseline
# migration for the schema Prisma believes exists, so `migrate dev` / `db push`
# / `migrate reset` would demand (or silently perform) a destructive reset. The
# same guarded pattern is used by the sibling travel-api project.
#
# GUARDRAIL: the pre-flight asserts the new table `shift_templates` is ABSENT
# and the new columns are ABSENT. A second run therefore FAILS LOUDLY instead
# of half-applying (or silently skipping) — an operator who re-runs this by
# accident sees a hard error, not a green "success" with a half-migrated
# database.
#
# Usage: bash scripts/migrations/apply-20261130090000-android-alignment.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261130090000_android_alignment"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

# ---------------------------------------------------------------------------
# The `mariadb` driver is used instead of the `mysql` CLI on purpose: it is
# already present (transitively, via @prisma/adapter-mariadb), so the script
# needs no PATH assumption about where MySQL was installed on Windows.
# Credentials come from DATABASE_URL in .env — never hardcoded here.
# ---------------------------------------------------------------------------

echo "=== pre-flight: shift_templates must be ABSENT and new columns must be ABSENT ==="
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

  if (existingTables.has('shift_templates')) {
    console.log('  shift_templates        ALREADY EXISTS — refusing to re-apply');
    problems++;
  } else {
    console.log('  shift_templates        absent, safe to create');
  }

  const columnChecks = [
    ['services', 'tracks_stock'],
    ['services', 'coin_out'],
    ['services', 'duration_min'],
    ['services', 'sort_order'],
    ['branches', 'open_time'],
    ['branches', 'close_time'],
    ['order_items', 'sort_order'],
  ];

  for (const [table, column] of columnChecks) {
    const rows = await conn.query(
      `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [dbName, table, column]
    );
    if (rows.length > 0) {
      console.log(`  ${table}.${column}  ALREADY EXISTS — refusing to re-apply`);
      problems++;
    } else {
      console.log(`  ${table}.${column}  absent, safe to add`);
    }
  }

  await conn.end();

  if (problems > 0) {
    console.error('');
    console.error(
      'FAIL: ' + problems + ' target object(s) already exist — refusing to re-apply. ' +
        'Nothing was changed.'
    );
    process.exit(1);
  }
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
NODE

echo
echo "=== applying ${MIGRATION} ==="
node <<'NODE'
require('dotenv').config({ quiet: true });
const fs = require('fs');
const mariadb = require('mariadb');

const SQL_FILE = 'prisma/migrations/20261130090000_android_alignment/migration.sql';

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
echo "=== post-check: shift_templates must now EXIST and new columns must EXIST ==="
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

  let missing = 0;

  if (!existingTables.has('shift_templates')) {
    console.log('  shift_templates        MISSING');
    missing++;
  } else {
    console.log('  shift_templates        OK');
  }

  const columnChecks = [
    ['services', 'tracks_stock'],
    ['services', 'coin_out'],
    ['services', 'duration_min'],
    ['services', 'sort_order'],
    ['branches', 'open_time'],
    ['branches', 'close_time'],
    ['order_items', 'sort_order'],
  ];

  for (const [table, column] of columnChecks) {
    const rows = await conn.query(
      `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [dbName, table, column]
    );
    if (rows.length === 0) {
      console.log(`  ${table}.${column}  MISSING`);
      missing++;
    } else {
      console.log(`  ${table}.${column}  OK`);
    }
  }

  await conn.end();

  if (missing > 0) {
    console.error('');
    console.error('FAIL: ' + missing + ' object(s) missing after apply.');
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
