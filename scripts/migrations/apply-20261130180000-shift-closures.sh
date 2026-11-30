#!/usr/bin/env bash
# Apply the Wave 4 shift_closures migration (20261130180000_shift_closures)
# to laundry_db and record it in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# GUARDRAIL: the pre-flight REFUSES to re-apply: shift_closures must NOT exist
# yet, and shift_templates/users/branches must exist for the FKs.
#
# Usage: bash scripts/migrations/apply-20261130180000-shift-closures.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261130180000_shift_closures"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: shift_closures must NOT exist; shift_templates must exist ==="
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
  if (existing.has('shift_closures')) {
    console.log('  shift_closures  ALREADY EXISTS — refusing to re-apply');
    problems++;
  } else {
    console.log('  shift_closures  absent, OK');
  }

  for (const t of ['shift_templates', 'users', 'branches']) {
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
echo "=== post-check: table exists, unique key + branch_id index present ==="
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
  if (existing.has('shift_closures')) {
    console.log('  shift_closures  present, OK');
  } else {
    console.log('  shift_closures  MISSING');
    problems++;
  }

  const idx = await conn.query(
    `SELECT INDEX_NAME AS i FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'shift_closures' AND COLUMN_NAME = 'branch_id'`,
    [dbName]
  );
  if (idx.length > 0) {
    console.log(`  shift_closures.branch_id indexed (${idx[0].i}), OK`);
  } else {
    console.log('  shift_closures.branch_id NOT indexed');
    problems++;
  }

  const uniq = await conn.query(
    `SELECT INDEX_NAME AS i FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'shift_closures' AND NON_UNIQUE = 0
       AND INDEX_NAME <> 'PRIMARY'`,
    [dbName]
  );
  if (uniq.length > 0) {
    console.log(`  unique key present (${uniq[0].i}), OK`);
  } else {
    console.log('  unique key on (branch_id, business_date, shift_template_id) MISSING');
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
