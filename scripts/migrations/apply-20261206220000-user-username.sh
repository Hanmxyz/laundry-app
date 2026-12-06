#!/usr/bin/env bash
# Apply the login-identity migration (20261206220000_user_username) to laundry_db
# and record it in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written SQL
# applied by this guarded script — see AGENTS.md.
#
# GUARDRAIL: the pre-flight REFUSES to re-apply (users.username must not exist
# yet, users must exist). The post-check asserts the UNIQUE index exists AND that
# no two rows share a username — the one failure mode the de-duplication step
# cannot rule out on a live database.
#
# Usage: bash scripts/migrations/apply-20261206220000-user-username.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261206220000_user_username"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: users.username must NOT exist, users must exist ==="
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

  if (!existing.has('users')) {
    console.log('  users  MISSING — apply the earlier migrations first');
    problems++;
  } else {
    console.log('  users  present, OK');
  }

  const cols = await conn.query(
    "SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users'",
    [dbName]
  );
  const colNames = new Set(cols.map((r) => r.c));
  if (colNames.has('username')) {
    console.log('  users.username  ALREADY EXISTS — refusing to re-apply');
    problems++;
  } else {
    console.log('  users.username  absent, OK');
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
  console.log('  DDL + backfill applied');
  await conn.end();
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
NODE

echo
echo "=== post-check: username column, UNIQUE index, no duplicates, email nullable ==="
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

  const cols = await conn.query(
    "SELECT COLUMN_NAME AS c, IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users'",
    [dbName]
  );
  const colNames = new Set(cols.map((r) => r.c));
  if (colNames.has('username')) {
    console.log('  users.username  present, OK');
  } else {
    console.log('  users.username  MISSING');
    problems++;
  }

  const emailCol = cols.find((r) => r.c === 'email');
  if (emailCol && emailCol.n === 'YES') {
    console.log('  users.email  nullable, OK');
  } else {
    console.log('  users.email  still NOT NULL');
    problems++;
  }

  const index = await conn.query(
    "SELECT INDEX_NAME AS i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = 'username' AND NON_UNIQUE = 0",
    [dbName]
  );
  if (index.length > 0) {
    console.log('  users_username_key  UNIQUE, OK');
  } else {
    console.log('  users_username_key  MISSING');
    problems++;
  }

  const dupes = await conn.query(
    'SELECT username, COUNT(*) AS c FROM users GROUP BY username HAVING c > 1'
  );
  if (dupes.length === 0) {
    console.log('  duplicate usernames  none, OK');
  } else {
    console.log('  duplicate usernames  ' + dupes.length + ' group(s) — de-duplication failed');
    problems++;
  }

  const nulls = await conn.query('SELECT COUNT(*) AS n FROM users WHERE username IS NULL');
  if (Number(nulls[0].n) === 0) {
    console.log('  NULL usernames  none, OK');
  } else {
    console.log('  NULL usernames  ' + nulls[0].n + ' row(s) — backfill incomplete');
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
