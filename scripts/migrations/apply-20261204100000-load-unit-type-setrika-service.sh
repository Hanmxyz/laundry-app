#!/usr/bin/env bash
# Apply the LOAD unit type + Setrika service migration
# (20261204100000_load_unit_type_setrika_service) to laundry_db and record it
# in Prisma's `_prisma_migrations` history.
#
# WHY NOT `prisma migrate dev`: laundry_db is UNMANAGED. DDL is hand-written
# SQL applied by this guarded script — see AGENTS.md.
#
# GUARDRAIL: the pre-flight REFUSES to re-apply: `services.unit_type` must not
# yet carry the LOAD member, and no `STRIKA` service row may exist.
#
# Usage: bash scripts/migrations/apply-20261204100000-load-unit-type-setrika-service.sh
set -euo pipefail

cd "$(dirname "$0")/../.."

MIGRATION="20261204100000_load_unit_type_setrika_service"
SQL="prisma/migrations/${MIGRATION}/migration.sql"

if [ ! -f "$SQL" ]; then
  echo "FAIL: $SQL not found"
  exit 1
fi

echo "=== pre-flight: LOAD member must NOT exist yet, STRIKA must NOT exist ==="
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
    "SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'services' AND COLUMN_NAME = 'unit_type'",
    [dbName]
  );
  if (cols.length === 0) {
    console.error('  services.unit_type  MISSING — apply earlier migrations first');
    process.exit(1);
  }
  const hasLoad = cols[0].t.includes("'LOAD'");
  if (hasLoad) {
    console.error('  services.unit_type  ALREADY carries LOAD — refusing to re-apply');
    process.exit(1);
  }
  console.log('  services.unit_type  no LOAD member yet, OK');

  const dup = await conn.query("SELECT COUNT(*) AS n FROM services WHERE code = 'STRIKA'");
  if (Number(dup[0].n) > 0) {
    console.error('  services.STRIKA  ALREADY EXISTS — refusing to re-apply');
    process.exit(1);
  }
  console.log('  services.STRIKA  absent, OK');

  await conn.end();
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
  console.log('  DDL + data corrections applied');
  await conn.end();
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
NODE

echo
echo "=== post-check: LOAD member present, units corrected, STRIKA exists ==="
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
    "SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'services' AND COLUMN_NAME = 'unit_type'",
    [dbName]
  );
  if (!cols[0].t.includes("'LOAD'")) {
    console.log('  services.unit_type  LOAD member MISSING');
    problems++;
  } else {
    console.log('  services.unit_type  LOAD member present, OK');
  }

  const badUnits = await conn.query(
    "SELECT code, unit_type FROM services WHERE (code IN ('CUCI','KERING','CK') AND unit_type <> 'LOAD') OR (code IN ('SABUN') AND unit_type <> 'SASET')"
  );
  if (badUnits.length > 0) {
    console.log('  unit corrections incomplete:', JSON.stringify(badUnits));
    problems++;
  } else {
    console.log('  CUCI/KERING/CK = LOAD, SABUN = SASET, OK');
  }

  const strika = await conn.query(
    "SELECT name, unit_type, category, price FROM services WHERE code = 'STRIKA'"
  );
  if (strika.length !== 1) {
    console.log('  services.STRIKA  missing');
    problems++;
  } else {
    console.log('  services.STRIKA =', JSON.stringify(strika[0]));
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
