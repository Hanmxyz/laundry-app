#!/usr/bin/env bash
# Apply the Phase 1 tenancy migration (20261123160000_init_tenancy) to laundry_db
# and record it in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. There is no baseline
# migration for the schema Prisma believes exists, so `migrate dev` / `db push`
# / `migrate reset` would demand (or silently perform) a destructive reset. The
# same guarded pattern is used by the sibling travel-api project.
#
# GUARDRAIL: the pre-flight asserts every one of the five target tables is
# ABSENT. A second run therefore FAILS LOUDLY instead of half-applying (or
# silently skipping) — an operator who re-runs this by accident sees a hard
# error, not a green "success" with a half-migrated database.
#
# Usage: bash scripts/migrations/apply-20261123160000-init-tenancy.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261123160000_init_tenancy"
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

echo "=== pre-flight: all five target tables must be ABSENT ==="
node <<'NODE'
require('dotenv').config({ quiet: true });
const mariadb = require('mariadb');

const TABLES = [
  'branches',
  'roles',
  'role_group_grants',
  'role_menu_grants',
  'users',
];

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
    'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
    [dbName]
  );
  const existing = new Set(rows.map((r) => r.t));

  let alreadyPresent = 0;
  for (const t of TABLES) {
    if (existing.has(t)) {
      console.log('  ' + t.padEnd(20) + 'ALREADY EXISTS — refusing to re-apply');
      alreadyPresent++;
    } else {
      console.log('  ' + t.padEnd(20) + 'absent, safe to create');
    }
  }

  await conn.end();

  if (alreadyPresent > 0) {
    console.error('');
    console.error(
      'FAIL: ' + alreadyPresent + ' of ' + TABLES.length +
        ' target table(s) already exist — refusing to re-apply. ' +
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

const SQL_FILE = 'prisma/migrations/20261123160000_init_tenancy/migration.sql';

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
echo "=== post-check: all five target tables must now EXIST ==="
node <<'NODE'
require('dotenv').config({ quiet: true });
const mariadb = require('mariadb');

const TABLES = [
  'branches',
  'roles',
  'role_group_grants',
  'role_menu_grants',
  'users',
];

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
    'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
    [dbName]
  );
  const existing = new Set(rows.map((r) => r.t));

  let missing = 0;
  for (const t of TABLES) {
    const ok = existing.has(t);
    if (!ok) missing++;
    console.log('  ' + t.padEnd(20) + (ok ? 'OK' : 'MISSING'));
  }

  await conn.end();

  if (missing > 0) {
    console.error('');
    console.error('FAIL: ' + missing + ' table(s) missing after apply.');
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
