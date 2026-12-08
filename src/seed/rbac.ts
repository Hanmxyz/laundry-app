/**
 * The RBAC grant matrix — ONE declarative source of truth for what each seeded
 * role may do on each menu key — plus the reconciling seeder that applies it to
 * `role_menu_grants`, and the verifier that proves the database matches it.
 *
 * WHY THIS IS NOT INLINE IN `src/seed.ts`
 *
 * Two reasons, both learned the hard way in the sibling travel-api project:
 *
 *   1. A plain `upsert` loop is only half a seeder. It CREATES the rows it lists
 *      and never REMOVES a row that was revoked from the matrix, so a grant that
 *      was taken away in code survives forever in the database and the RBAC
 *      screen keeps showing a permission the guard no longer intends. Every role
 *      is therefore reconciled: rows the matrix does not list are DELETED, and
 *      rows whose `menu` is not a registered key at all (a rename leftover) are
 *      deleted too. A re-run of the seeder is a no-op.
 *
 *   2. The matrix is DATA, not a script body: a future RBAC screen reads
 *      `RBAC_MATRIX` and renders exactly what the seeder writes, so the screen
 *      and the database can never drift apart.
 *
 * MENU KEYS ARE NEVER HARDCODED. The key list comes from
 * `src/domain/permissions/menus.ts` (`MENU_KEYS`). A key that is not in that
 * registry can never match a `checkPermission` guard, so the seeder refuses to
 * write it and reports it as an error.
 */
import { prisma } from '../config/database';
import { Prisma } from '../config/database';
import { MENU_KEYS, findUnknownMenuKeys, isMenuKey, type MenuKey } from '../domain/permissions/menus';

export interface GrantFlags {
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
}

export interface MatrixGrant extends GrantFlags {
  menu: MenuKey;
}

/** The five system roles the base seed creates. */
export type SeedRoleName = 'SUPER_ADMIN' | 'PUSAT_AUDITOR' | 'ADMIN_CABANG' | 'KASIR' | 'GUDANG';

export interface RoleGrantMatrix {
  role: SeedRoleName;
  grants: MatrixGrant[];
}

const NO_ACCESS: GrantFlags = { canRead: false, canCreate: false, canUpdate: false, canDelete: false };
const READ_ONLY: GrantFlags = { canRead: true, canCreate: false, canUpdate: false, canDelete: false };

/**
 * Read on EVERY registered key, with the listed write overrides. Derived from
 * `MENU_KEYS` on purpose: adding a menu key to the registry gives these roles a
 * read grant automatically, without touching this file.
 */
function readAllWithWrites(
  writes: Partial<Record<MenuKey, Partial<GrantFlags>>> = {}
): MatrixGrant[] {
  return MENU_KEYS.map((menu) => ({ menu, ...READ_ONLY, ...(writes[menu] ?? {}) }));
}

/** Only the listed keys, each with exactly the flags given (default: no access). */
function only(rows: ReadonlyArray<readonly [MenuKey, Partial<GrantFlags>]>): MatrixGrant[] {
  return rows.map(([menu, flags]) => ({ menu, ...NO_ACCESS, ...flags }));
}

/**
 * THE MATRIX.
 *
 * SUPER_ADMIN holds NO rows: `roles.is_super = true` makes `checkPermission`
 * bypass the grant lookup entirely, so an explicit row would be a lie — it would
 * imply the guard reads it. The seeder prints a line saying so.
 *
 * PUSAT_AUDITOR is the "central office only monitors" rule expressed as data:
 * read on every key, zero writes everywhere.
 *
 * ADMIN_CABANG runs one branch. It writes its own staff, customers, orders,
 * payments, receivables, shifts, expenses AND its own shelf counts: stock is
 * entered MANUALLY per branch (Phase 4 decision), so counting the shelf is a
 * branch action, not a central-warehouse one. It may read (never write) the
 * catalogue, because prices and products are set by the central office.
 *
 * KASIR is the till: customers/orders/payments plus read-only catalogue, shifts
 * and receivables. It reads stock levels (it needs to know whether an accessory
 * can be sold) but does NOT correct them — a sale moves stock through the order
 * module, which writes its own movement row.
 *
 * GUDANG is the warehouse hand: it owns the shelf count outright.
 */
export const RBAC_MATRIX: readonly RoleGrantMatrix[] = [
  {
    role: 'SUPER_ADMIN',
    grants: [],
  },
  {
    role: 'PUSAT_AUDITOR',
    // Read on every key, `branchExpenses` included: an auditor has to be able to
    // see what a branch bought. The grant that moves stock is canCreate /
    // canUpdate, and this role holds neither — so the read-only invariant of
    // phase2b ("every menu is readable") stays true.
    grants: readAllWithWrites(),
  },
  {
    role: 'ADMIN_CABANG',
    grants: readAllWithWrites({
      users: { canCreate: true, canUpdate: true },
      // No canDelete anywhere else in this matrix: removing a master row that a
      // transaction already points at destroys the audit trail, so the write
      // side deactivates (status -> INACTIVE) instead of deleting.
      //
      // `employees` is the ONE exception, and only because the row itself has
      // no dependents: the audit trail hangs off the LOGIN, not the payroll row.
      // The usecase still refuses (409) the moment that login recorded anything,
      // so this grant can only ever remove a person who never worked a shift.
      employees: { canCreate: true, canUpdate: true, canDelete: true },
      // Branch-owned services: the branch may create/update its OWN private
      // service rows (branch_id = its branch). The router enforces the
      // ownership server-side — a GLOBAL row is still central-office-only,
      // so this grant alone never opens the shared catalogue.
      //
      // `canDelete` here does NOT remove a row: DELETE /api/services/:id is the
      // ARCHIVE (soft delete) route, which sets archived_at and keeps every
      // nota line, price history and stock movement resolvable.
      services: { canCreate: true, canUpdate: true, canDelete: true },
      // canDelete here does NOT delete a customer: the route is
      // DELETE /api/customers/:id/membership and all it removes is `is_member`.
      // The row, its code and every nota pointing at it survive, which is why
      // the "no canDelete" rule above does not apply. It is still the sharper
      // grant on purpose — dropping a membership takes redeemable rewards away,
      // so it is not something a plain canUpdate should reach by accident.
      customers: { canCreate: true, canUpdate: true, canDelete: true },
      orders: { canCreate: true, canUpdate: true },
      payments: { canCreate: true },
      receivables: { canCreate: true, canUpdate: true },
      shiftTemplates: { canCreate: true, canUpdate: true },
      expenses: { canCreate: true, canUpdate: true },
      // Restocking the branch's own shelf: this is the branch owner's grant, and
      // it is what a RESTOCK expense (plus its void/re-activate) requires on top
      // of `expenses`. Read comes from `readAllWithWrites`. KASIR and GUDANG get
      // no row at all, so a cashier cannot add stock by filing an expense.
      branchExpenses: { canCreate: true, canUpdate: true },
      // Decides (approve/reject) void requests; a requester cannot decide own.
      voidRequests: { canCreate: true, canUpdate: true },
      // Closes the shift (TutupKasir): full control over the snapshot, plus the
      // settlement of an auto-closed one (PATCH /:id/settle) — the drawer is
      // counted by the cashier who worked the shift, so the branch admin has to
      // be able to record it too.
      shiftClosures: { canCreate: true, canUpdate: true },
      stockMovements: { canCreate: true },
      // The branch records its own coin harvests / compensation / purchases.
      coinMovements: { canCreate: true },
      // The branch counts its own shelf: manual stock is a branch action. Every
      // write still lands as a movement row, so "manual" stays auditable.
      branchStock: { canUpdate: true },
      // Wave 6: the branch admin reads promos (they change what a nota charges)
      // but never writes one — a promo is a central-office marketing rule and
      // the write routes carry superAdminOnly. It sets its OWN branch's price
      // overrides and reads its own price history (its rows + base rows).
      promos: { canRead: true },
      branchPrices: { canRead: true, canUpdate: true },
      priceHistories: { canRead: true },
    }),
  },
  {
    role: 'KASIR',
    grants: only([
      ['customers', { canRead: true, canCreate: true }],
      ['services', { canRead: true }],
      ['orders', { canRead: true, canCreate: true, canUpdate: true }],
      ['payments', { canRead: true, canCreate: true }],
      ['shiftTemplates', { canRead: true }],
      ['receivables', { canRead: true }],
      // The till writes money-out lines and files void requests; it never
      // approves one (canUpdate stays off — a cashier cannot void own work).
      ['expenses', { canRead: true, canCreate: true }],
      ['voidRequests', { canRead: true, canCreate: true }],
      // The till closes its own shift (TutupKasir) and reads the rekap. canUpdate
      // is the SETTLEMENT of a shift that auto-closed at logout: the drawer is
      // counted by the cashier who worked it, so the till itself must be able to
      // record the count (it edits the existing row, it never creates a second).
      ['shiftClosures', { canRead: true, canCreate: true, canUpdate: true }],
      ['reports', { canRead: true }],
      // Reads the shelf so it knows whether an accessory can still be sold; a
      // sale moves stock through the order module, never by editing the count.
      ['branchStock', { canRead: true }],
      // Reads the coin ledger and records harvest/purchase/compensation lines.
      ['coinMovements', { canRead: true, canCreate: true }],
      // Wave 7: the cashier must SEE whether a customer earned a free nota
      // (the counter runs on the customer screen). REDEEMING a slot is
      // deliberately NOT a kasir action: `useFree` on order create requires
      // loyalty canUpdate (or superadmin), which the kasir role lacks.
      ['loyalty', { canRead: true }],
      // Wave 13: the cashier screen shows "1 load gratis tersedia", so the till
      // must READ the LOAD promo policy and a customer's reward status. WRITING
      // it stays central-office: switching the promo on or moving the threshold
      // is a shop-wide decision, the same reasoning that keeps `useFree` off the
      // kasir role.
      ['loadPromo', { canRead: true }],
      // Wave 8: the till must read the EFFECTIVE price for its own branch.
      // `services canRead` above returns the catalogue base price, which is
      // wrong in any branch that carries an override — the kasir would build a
      // nota at the base price and the server would 400 it on mismatch.
      // READ ONLY: setting an override stays with ADMIN_CABANG / SUPER_ADMIN.
      ['branchPrices', { canRead: true }],
    ]),
  },
  {
    role: 'GUDANG',
    grants: only([
      ['stockMovements', { canRead: true, canCreate: true }],
      ['branchStock', { canRead: true, canUpdate: true }],
      ['units', { canRead: true }],
      ['categories', { canRead: true }],
      ['services', { canRead: true }],
    ]),
  },
];

const FLAG_KEYS = ['canRead', 'canCreate', 'canUpdate', 'canDelete'] as const;
type FlagKey = (typeof FLAG_KEYS)[number];

const FLAG_LETTERS: Record<FlagKey, string> = {
  canRead: 'R',
  canCreate: 'C',
  canUpdate: 'U',
  canDelete: 'D',
};

function sameFlags(a: GrantFlags, b: GrantFlags): boolean {
  return FLAG_KEYS.every((key) => a[key] === b[key]);
}

function fmtFlags(flags: GrantFlags): string {
  const on = FLAG_KEYS.filter((key) => flags[key]).map((key) => FLAG_LETTERS[key]);
  return on.length > 0 ? on.join('') : '-';
}

function pickFlags(row: GrantFlags): GrantFlags {
  return {
    canRead: row.canRead,
    canCreate: row.canCreate,
    canUpdate: row.canUpdate,
    canDelete: row.canDelete,
  };
}

/** Raised for a matrix that cannot be applied. NOTHING has been written. */
export class RbacMatrixError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RbacMatrixError';
  }
}

export interface SeedRbacOptions {
  /** Print the plan, write nothing. */
  dryRun?: boolean;
  /** Sink for progress lines (silence it in tests). */
  log?: (line: string) => void;
  /** Override the matrix — tests only; production always uses RBAC_MATRIX. */
  matrix?: readonly RoleGrantMatrix[];
}

export interface SeedRbacResult {
  dryRun: boolean;
  created: number;
  updated: number;
  unchanged: number;
  deleted: number;
  staleDeleted: number;
  staleKeys: string[];
}

interface ExistingGrant extends GrantFlags {
  id: number;
  roleId: number;
  menu: string;
}

/**
 * Apply `RBAC_MATRIX` to `role_menu_grants` — upserting what the matrix lists
 * and DELETING what it does not. Safe to run repeatedly: a second run reports
 * every row as unchanged and writes nothing.
 */
export async function seedRbac(options: SeedRbacOptions = {}): Promise<SeedRbacResult> {
  const { dryRun = false, log = console.log } = options;
  const matrix = options.matrix ?? RBAC_MATRIX;

  // ---- 1. Fail loudly BEFORE any write: every matrix key must be registered.
  const matrixKeys = matrix.flatMap((entry) => entry.grants.map((grant) => grant.menu));
  const unknownMatrixKeys = findUnknownMenuKeys(matrixKeys);
  if (unknownMatrixKeys.length > 0) {
    throw new RbacMatrixError(
      `The RBAC matrix references ${unknownMatrixKeys.length} key(s) that are NOT in MENU_KEYS: ` +
        `${unknownMatrixKeys.join(', ')}. Such a key could never match a guard. ` +
        'Nothing was written.'
    );
  }

  // ---- 2. Resolve the roles. A missing role means the base seed has not run.
  const roles = await prisma.role.findMany({
    where: { name: { in: matrix.map((entry) => entry.role) } },
    select: { id: true, name: true },
  });
  const roleIdByName = new Map<string, number>(roles.map((role) => [role.name, role.id]));
  const missingRoles = matrix
    .map((entry) => entry.role)
    .filter((name) => !roleIdByName.has(name));
  if (missingRoles.length > 0) {
    throw new RbacMatrixError(
      `Role(s) missing from the database: ${missingRoles.join(', ')}. ` +
        'Run `npm run db:seed` first. Nothing was written.'
    );
  }

  // ---- 3. Read the current state once (the table is small).
  const existing: ExistingGrant[] = await prisma.roleMenuGrant.findMany({
    select: {
      id: true,
      roleId: true,
      menu: true,
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
    },
  });

  const toCreate: Array<{ role: SeedRoleName; roleId: number; grant: MatrixGrant }> = [];
  const toUpdate: Array<{ role: SeedRoleName; roleId: number; grant: MatrixGrant; was: GrantFlags }> = [];
  const deleteIds: number[] = [];
  const deleteReasons = new Map<number, string>();
  const staleKeys: string[] = [];

  log(dryRun ? 'RBAC seed — DRY RUN (nothing will be written)' : 'RBAC seed — applying the matrix');

  for (const entry of matrix) {
    const roleId = roleIdByName.get(entry.role);
    if (roleId === undefined) continue; // unreachable: checked above

    if (entry.role === 'SUPER_ADMIN') {
      log(
        '  SUPER_ADMIN: no grant rows — roles.is_super = true makes checkPermission bypass ' +
          'the grant lookup, so a row here would only mislead an RBAC screen.'
      );
    }

    const desired = new Map<string, MatrixGrant>(entry.grants.map((grant) => [grant.menu, grant]));
    const current = existing.filter((row) => row.roleId === roleId);

    for (const grant of entry.grants) {
      const row = current.find((candidate) => candidate.menu === grant.menu);
      if (!row) {
        toCreate.push({ role: entry.role, roleId, grant });
        log(`  create  ${entry.role.padEnd(14)} ${grant.menu.padEnd(15)} ${fmtFlags(grant)}`);
        continue;
      }
      if (sameFlags(pickFlags(row), grant)) continue; // already correct: no write
      toUpdate.push({ role: entry.role, roleId, grant, was: pickFlags(row) });
      log(
        `  update  ${entry.role.padEnd(14)} ${grant.menu.padEnd(15)} ` +
          `${fmtFlags(pickFlags(row))} -> ${fmtFlags(grant)}`
      );
    }

    for (const row of current) {
      if (desired.has(row.menu)) continue;
      if (!isMenuKey(row.menu)) continue; // handled as a stale key below
      deleteIds.push(row.id);
      deleteReasons.set(row.id, `not granted to ${entry.role}`);
      log(
        `  delete  ${entry.role.padEnd(14)} ${row.menu.padEnd(15)} ${fmtFlags(pickFlags(row))} ` +
          '(not in the role matrix — revoked)'
      );
    }
  }

  // ---- 4. Stale keys: rows whose `menu` is not a registered key at all.
  // They can never match a guard, so they are dead weight that makes an RBAC
  // screen lie. Deleted for EVERY role, not just the ones in the matrix.
  for (const row of existing) {
    if (isMenuKey(row.menu)) continue;
    if (!staleKeys.includes(row.menu)) staleKeys.push(row.menu);
    if (deleteReasons.has(row.id)) continue;
    deleteIds.push(row.id);
    deleteReasons.set(row.id, 'menu key is not in MENU_KEYS');
    log(`  delete  role#${row.roleId} ${row.menu.padEnd(15)} (menu key is not in MENU_KEYS — stale)`);
  }

  const unchanged = matrixKeys.length - toCreate.length - toUpdate.length;

  if (!dryRun) {
    const ops: Prisma.PrismaPromise<unknown>[] = [];
    for (const item of toCreate) {
      ops.push(
        prisma.roleMenuGrant.create({
          data: { roleId: item.roleId, menu: item.grant.menu, ...pickFlags(item.grant) },
        })
      );
    }
    for (const item of toUpdate) {
      ops.push(
        prisma.roleMenuGrant.update({
          where: { roleId_menu: { roleId: item.roleId, menu: item.grant.menu } },
          data: pickFlags(item.grant),
        })
      );
    }
    if (deleteIds.length > 0) {
      ops.push(prisma.roleMenuGrant.deleteMany({ where: { id: { in: deleteIds } } }));
    }
    if (ops.length > 0) await prisma.$transaction(ops);
  }

  const result: SeedRbacResult = {
    dryRun,
    created: toCreate.length,
    updated: toUpdate.length,
    unchanged,
    deleted: deleteIds.length,
    staleDeleted: staleKeys.length,
    staleKeys,
  };

  log('');
  log(
    `  ${dryRun ? 'would be ' : ''}created=${result.created} updated=${result.updated} ` +
      `unchanged=${result.unchanged} deleted=${result.deleted} staleKeys=${result.staleKeys.length}`
  );
  if (!dryRun && toCreate.length + toUpdate.length + deleteIds.length === 0) {
    log('  No changes needed — the database already matches the matrix.');
  }

  return result;
}

export interface RbacVerifyResult {
  ok: boolean;
  problems: string[];
  checked: number;
}

/**
 * Re-read the database and assert it equals the matrix EXACTLY: no missing row,
 * no extra row, no drifted flags, no stale key, and zero write flags for
 * PUSAT_AUDITOR on every menu. Read-only.
 */
export async function verifyRbac(
  options: { matrix?: readonly RoleGrantMatrix[]; log?: (line: string) => void } = {}
): Promise<RbacVerifyResult> {
  const { log = console.log } = options;
  const matrix = options.matrix ?? RBAC_MATRIX;

  const unknownMatrixKeys = findUnknownMenuKeys(
    matrix.flatMap((entry) => entry.grants.map((grant) => grant.menu))
  );
  if (unknownMatrixKeys.length > 0) {
    throw new RbacMatrixError(
      `The RBAC matrix references key(s) that are NOT in MENU_KEYS: ${unknownMatrixKeys.join(', ')}.`
    );
  }

  const matrixRoles = new Set<string>(matrix.map((entry) => entry.role));
  const rows = await prisma.roleMenuGrant.findMany({
    select: {
      menu: true,
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      role: { select: { name: true } },
    },
  });

  const problems: string[] = [];
  const seen = new Set<string>();
  let checked = 0;

  for (const entry of matrix) {
    for (const grant of entry.grants) {
      checked += 1;
      const key = `${entry.role}|${grant.menu}`;
      const row = rows.find((candidate) => candidate.role.name === entry.role && candidate.menu === grant.menu);
      if (!row) {
        problems.push(`MISSING  ${entry.role} / ${grant.menu} — expected ${fmtFlags(grant)}`);
        continue;
      }
      seen.add(key);
      const actual = pickFlags(row);
      if (!sameFlags(actual, grant)) {
        problems.push(
          `MISMATCH ${entry.role} / ${grant.menu} — expected ${fmtFlags(grant)}, found ${fmtFlags(actual)}`
        );
      }
    }
  }

  for (const row of rows) {
    const role = row.role.name;
    if (!isMenuKey(row.menu)) {
      problems.push(`STALE    ${role} / ${row.menu} — menu key is not in MENU_KEYS`);
      continue;
    }
    if (matrixRoles.has(role) && !seen.has(`${role}|${row.menu}`)) {
      problems.push(`EXTRA    ${role} / ${row.menu} — ${fmtFlags(pickFlags(row))} is not in the matrix`);
    }
    if (role === 'PUSAT_AUDITOR' && (row.canCreate || row.canUpdate || row.canDelete)) {
      problems.push(
        `WRITE    PUSAT_AUDITOR / ${row.menu} — a central-office monitor must hold no write flag ` +
          `(found ${fmtFlags(pickFlags(row))})`
      );
    }
  }

  const ok = problems.length === 0;
  if (ok) {
    log(`  verify OK — ${checked} matrix row(s) match the database exactly, no extra rows, no stale keys.`);
  } else {
    log(`  verify FAILED — ${problems.length} problem(s):`);
    for (const problem of problems) log(`    ${problem}`);
  }

  return { ok, problems, checked };
}
