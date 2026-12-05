#!/usr/bin/env bash
# Apply the branch-owned services migration (20261205100000_branch_owned_services)
# to laundry_db and record it in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# GUARDRAIL: the pre-flight REFUSES to re-apply — `services.branch_id` must
# not exist yet.
#
# Usage: bash scripts/migrations/apply-20261205100000-branch-owned-services.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261205100000_branch_owned_services"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: services.branch_id must NOT exist yet ==="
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

  const cols = await conn.query(
    "SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'services' AND COLUMN_NAME = 'branch_id'",
    [dbName]
  );
  if (cols.length > 0) {
    console.error('  services.branch_id  ALREADY EXISTS — refusing to re-apply');
    process.exit(1);
  }
  console.log('  services.branch_id  not present yet, OK');

  await conn.end();
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
NODE

echo
echo "=== applying DDL ==="
node <<'NODE'
require('dotenv').config({ quiet: true });
const fs = require('fs');
const mariadb = require('mariadb');

const url = new URL(process.env.DATABASE_URL);
const dbName = url.pathname.replace(/^\//, '');
const SQL_FILE = 'prisma/migrations/20261205100000_branch_owned_services/migration.sql';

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
  console.log('  DDL applied (column, FK, index)');
  await conn.end();
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
NODE

echo
echo "=== post-check: column, FK and index present ==="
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

  const cols = await conn.query(
    "SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'services' AND COLUMN_NAME = 'branch_id'",
    [dbName]
  );
  if (cols.length === 0 || cols[0].nullable !== 'YES') {
    console.log('  services.branch_id  MISSING or NOT NULL');
    problems++;
  } else {
    console.log('  services.branch_id  present and nullable, OK');
  }

  const fks = await conn.query(
    "SELECT CONSTRAINT_NAME AS name FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'services' AND CONSTRAINT_TYPE = 'FOREIGN KEY' AND CONSTRAINT_NAME = 'fk_services_branch'",
    [dbName]
  );
  if (fks.length === 0) {
    console.log('  fk_services_branch  MISSING');
    problems++;
  } else {
    console.log('  fk_services_branch  present, OK');
  }

  const idx = await conn.query(
    "SELECT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'services' AND INDEX_NAME = 'idx_services_branch_id'",
    [dbName]
  );
  if (idx.length === 0) {
    console.log('  idx_services_branch_id  MISSING');
    problems++;
  } else {
    console.log('  idx_services_branch_id  present, OK');
  }

  const global = await conn.query('SELECT COUNT(*) AS n FROM services WHERE branch_id IS NULL');
  console.log(`  existing rows still global: ${global[0].n}`);

  await conn.end();
  process.exit(problems > 0 ? 1 : 0);
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
NODE

echo
echo "=== recording migration in Prisma history ==="
npx prisma migrate resolve --applied "${MIGRATION}" 2>&1 | tail -5

echo
echo "=== regenerating the Prisma client ==="
npx prisma generate 2>&1 | tail -3

echo
echo "DONE — ${MIGRATION} applied."
