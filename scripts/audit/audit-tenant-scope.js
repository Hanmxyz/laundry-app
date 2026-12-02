#!/usr/bin/env node
/**
 * Tenant-scope audit — catches the class of bug where a new tenant-scoped table
 * forgets `branch_id`, forgets its index, or points its FK somewhere else.
 *
 *   node scripts/audit/audit-tenant-scope.js
 *   node scripts/audit/audit-tenant-scope.js --json
 *
 * WHAT IT ASSERTS, for every table NOT in the allow-list below:
 *   1. it HAS a `branch_id` column            (missing  -> FAIL)
 *   2. that column is indexed — either its own index or the LEADING column of a
 *      composite index                        (missing  -> FAIL)
 *   3. the FK on that column points at `branches.id` (missing/misdirected -> FAIL)
 *   4. `branch_id` is NOT NULL                 (nullable -> WARN, not a failure)
 *
 * WHY THE NULLABLE CASE IS ONLY A WARNING: a nullable `branch_id` is legitimate
 * for `users` (a central-office account belongs to no branch) and for a few
 * deliberately global tables. On a transactional table it is almost always a
 * bug: the row belongs to no tenant, so every scoped query silently ignores it
 * and the branch that created it can never see it again. It is a warning rather
 * than a failure because only a human can tell "by design" from "forgot to
 * backfill" — the audit's job is to make the question impossible to skip.
 *
 * TODAY (Phase 2B) the schema holds NO transactional tables: branches, roles,
 * the two grant tables and users are all global. So this audit legitimately
 * reports zero tenant-scoped tables and PASSES. That is the point — it is a
 * ratchet, not a snapshot: the moment a new transactional table (orders,
 * payments, shifts, expenses, branch_stock, ...) is added without an indexed,
 * non-nullable `branch_id`, this script FAILS and names the table.
 *
 * Exit code: 0 when clean, 1 when there is any FAIL (WARN never fails).
 */
'use strict';

require('dotenv').config({ quiet: true });
const mariadb = require('mariadb');

/**
 * Tables that are DELIBERATELY not tenant-scoped, with the reason. Adding a
 * table here is a design statement, not a convenience: everything else is
 * expected to be branch-owned.
 */
const GLOBAL_TABLES = new Map([
  // It IS the tenant: `branches.id` is the value every other table points at.
  ['branches', 'is the tenant itself'],
  // A role is a reusable permission template; it is bound to a user, not a branch.
  ['roles', 'permission template, branch-agnostic by design'],
  // Role-level grant tables hang off `roles`; they describe capability, not data.
  ['role_group_grants', 'hangs off roles, not off branch data'],
  ['role_menu_grants', 'hangs off roles, not off branch data'],
  // Central-office accounts have no branch; branch_id is NULLABLE by design.
  ['users', 'central-office accounts have branch_id NULL by design'],
  // Prisma's own bookkeeping table.
  ['_prisma_migrations', 'Prisma migration history, no tenant dimension'],
  // Service catalogue + prices are set by the central office, not per branch.
  // The table EXISTS (migration 20261126140000_master_catalogues) and is global
  // on purpose: one price list for every branch, written super-admin only.
  ['services', 'pusat-owned service catalogue: one price list for every branch'],
  // Accessory catalogue: one central stock counter plus a per-branch breakdown
  // held in a separate branch_stock table (Phase 4), so the catalogue row itself
  // is global. Exists since 20261126140000_master_catalogues.
  ['products', 'pusat-owned accessory catalogue; per-branch stock lives in its own table'],
  // Unit and category lookup lists are shared by every branch. Both exist since
  // migration 20261126140000_master_catalogues and carry no branch_id by design.
  ['units', 'shared measurement-unit lookup list (no per-branch dimension)'],
  ['categories', 'shared category lookup list (no per-branch dimension)'],
  // Wave 6: a promo is a CENTRAL-OFFICE marketing rule (like `services`, the
  // price domain is pusat-owned) — it applies to every branch equally, so a
  // branch_id on it would be a number that describes nothing.
  ['promos', 'pusat-owned marketing rule: one promo applies to every branch equally'],
  // Wave 7: the loyalty threshold (one free nota per N qualified orders) is a
  // shop-wide policy owned by the central office — a per-branch threshold would
  // let a member earn a different number of free notas depending on which
  // branch served them, which describes nothing. Single singleton row (id=1).
  ['loyalty_settings', 'pusat-owned loyalty threshold: one programme, every branch equally'],
]);

const SCHEMA_QUERIES = {
  tables: `SELECT TABLE_NAME AS name
             FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
            ORDER BY TABLE_NAME`,
  columns: `SELECT TABLE_NAME AS tbl, COLUMN_NAME AS col, IS_NULLABLE AS nullable, COLUMN_TYPE AS type
              FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = ?`,
  indexes: `SELECT TABLE_NAME AS tbl, INDEX_NAME AS idx, COLUMN_NAME AS col, SEQ_IN_INDEX AS seq
              FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = ?
             ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
  foreignKeys: `SELECT TABLE_NAME AS tbl, COLUMN_NAME AS col,
                      REFERENCED_TABLE_NAME AS refTable, REFERENCED_COLUMN_NAME AS refCol
                 FROM information_schema.KEY_COLUMN_USAGE
                WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
};

async function connect() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL is not set (expected in .env)');

  const url = new URL(raw);
  const database = url.pathname.replace(/^\//, '');
  if (!database) throw new Error('DATABASE_URL has no database name');

  const connection = await mariadb.createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    // Never logged, never printed.
    password: decodeURIComponent(url.password),
    database,
    allowPublicKeyRetrieval: true,
  });

  return { connection, database };
}

async function inspect(connection, database) {
  const [tables, columns, indexes, foreignKeys] = await Promise.all([
    connection.query(SCHEMA_QUERIES.tables, [database]),
    connection.query(SCHEMA_QUERIES.columns, [database]),
    connection.query(SCHEMA_QUERIES.indexes, [database]),
    connection.query(SCHEMA_QUERIES.foreignKeys, [database]),
  ]);
  return { tables, columns, indexes, foreignKeys };
}

function auditTable(table, schema) {
  const column = schema.columns.find((row) => row.tbl === table && row.col === 'branch_id');
  const issues = [];

  if (!column) {
    return {
      table,
      branchId: false,
      nullable: null,
      indexed: false,
      fkToBranches: false,
      status: 'FAIL',
      issues: ['no branch_id column — a tenant-scoped table without a tenant key'],
    };
  }

  // An index only scopes a lookup when branch_id is its LEADING column.
  const indexed = schema.indexes.some(
    (row) => row.tbl === table && row.col === 'branch_id' && Number(row.seq) === 1
  );
  const fkToBranches = schema.foreignKeys.some(
    (row) =>
      row.tbl === table &&
      row.col === 'branch_id' &&
      row.refTable === 'branches' &&
      row.refCol === 'id'
  );
  const nullable = column.nullable === 'YES';

  if (!indexed) {
    issues.push('branch_id is not the leading column of any index — scoped queries table-scan');
  }
  if (!fkToBranches) {
    issues.push('branch_id has no foreign key to branches.id — a dangling tenant is possible');
  }
  if (nullable) {
    issues.push('branch_id is NULLABLE — a row with no branch is invisible to every scoped query');
  }

  const status = !indexed || !fkToBranches ? 'FAIL' : nullable ? 'WARN' : 'PASS';

  return { table, branchId: true, nullable, indexed, fkToBranches, status, issues };
}

function pad(value, width) {
  return String(value).padEnd(width);
}

function printReport(report) {
  const { database, globalTables, tenantTables, summary } = report;

  console.log(`=== tenant-scope audit — ${database} ===`);
  console.log('');
  console.log('GLOBAL — deliberately not tenant-scoped (allow-list)');
  for (const entry of globalTables) {
    const note = entry.present ? entry.reason : `${entry.reason} (table not present yet)`;
    console.log(`  ${pad(entry.table, 22)} ${note}`);
  }

  console.log('');
  console.log('TENANT-SCOPED — must carry an indexed, non-nullable branch_id -> branches.id');
  if (tenantTables.length === 0) {
    console.log('  (none yet — no transactional table exists in this schema)');
  } else {
    console.log(
      `  ${pad('TABLE', 22)} ${pad('branch_id', 10)} ${pad('nullable', 9)} ${pad('indexed', 8)} ${pad('fk', 4)} STATUS`
    );
    for (const row of tenantTables) {
      console.log(
        `  ${pad(row.table, 22)} ${pad(row.branchId ? 'yes' : 'MISSING', 10)} ` +
          `${pad(row.nullable === null ? '-' : row.nullable ? 'YES' : 'no', 9)} ` +
          `${pad(row.indexed ? 'yes' : 'NO', 8)} ${pad(row.fkToBranches ? 'yes' : 'NO', 4)} ${row.status}`
      );
      for (const issue of row.issues) console.log(`      - ${issue}`);
    }
  }

  console.log('');
  console.log(
    `SUMMARY  tenant-scoped=${tenantTables.length} pass=${summary.pass} warn=${summary.warn} fail=${summary.fail}`
  );
  if (summary.fail > 0) {
    console.log('FAIL: at least one table is not properly tenant-scoped (see the FAIL rows above).');
  } else if (summary.warn > 0) {
    console.log('PASS with warnings: nullable branch_id found — confirm it is intentional.');
  } else {
    console.log('PASS: every tenant-scoped table carries an indexed, non-nullable branch_id -> branches.id.');
  }
}

async function main() {
  const asJson = process.argv.slice(2).includes('--json');
  const { connection, database } = await connect();

  try {
    const schema = await inspect(connection, database);
    const present = new Set(schema.tables.map((row) => row.name));

    const globalTables = [...GLOBAL_TABLES.entries()].map(([table, reason]) => ({
      table,
      reason,
      present: present.has(table),
    }));

    const tenantTables = schema.tables
      .map((row) => row.name)
      .filter((table) => !GLOBAL_TABLES.has(table))
      .map((table) => auditTable(table, schema));

    const summary = {
      pass: tenantTables.filter((row) => row.status === 'PASS').length,
      warn: tenantTables.filter((row) => row.status === 'WARN').length,
      fail: tenantTables.filter((row) => row.status === 'FAIL').length,
    };

    const report = {
      generatedAt: new Date().toISOString(),
      database,
      ok: summary.fail === 0,
      summary,
      globalTables,
      tenantTables,
    };

    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printReport(report);
    }

    process.exitCode = summary.fail > 0 ? 1 : 0;
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  console.error('FAIL:', error instanceof Error ? error.message : error);
  process.exit(1);
});
