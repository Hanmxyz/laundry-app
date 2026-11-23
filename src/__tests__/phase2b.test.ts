/**
 * Phase 2B acceptance gate — the RBAC grant matrix seeder RECONCILES.
 *
 * The defect this suite exists for: a seeder that only upserts leaves a revoked
 * grant in `role_menu_grants` forever, and leaves rows behind whose `menu` key
 * was renamed and no longer exists in `MENU_KEYS`. Both rows are dead weight
 * that makes an RBAC screen lie about what a role can do.
 *
 * The suite injects exactly those two rows (a write flag the matrix does not
 * grant, plus a menu key that is not in the registry), runs the seeder through
 * its exported `seedRbac()` function — no subprocess — and asserts both are
 * gone, the matrix rows are present, and PUSAT_AUDITOR holds no write flag.
 *
 * Fixtures are per-run suffixed and removed in `afterAll`, which also re-applies
 * the matrix so the database is left exactly as the seeder would leave it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../config/database';
import { MENU_KEYS } from '../domain/permissions/menus';
import { RBAC_MATRIX, seedRbac, verifyRbac } from '../seed/rbac';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

/** A key that deliberately does NOT exist in MENU_KEYS (a rename leftover). */
const FAKE_MENU = `totallyFakeKey_${RUN}`;

const silent = () => {};

let adminCabangRoleId: number;

async function ensureRoles(): Promise<void> {
  const roles: Array<{ name: string; isSuper: boolean; scopeType: 'ALL' | 'BRANCH' }> = [
    { name: 'SUPER_ADMIN', isSuper: true, scopeType: 'ALL' },
    { name: 'PUSAT_AUDITOR', isSuper: false, scopeType: 'ALL' },
    { name: 'ADMIN_CABANG', isSuper: false, scopeType: 'BRANCH' },
    { name: 'KASIR', isSuper: false, scopeType: 'BRANCH' },
    { name: 'GUDANG', isSuper: false, scopeType: 'BRANCH' },
  ];

  for (const role of roles) {
    await prisma.role.upsert({
      where: { name: role.name },
      update: {},
      create: { ...role, isSystem: true },
    });
  }

  const admin = await prisma.role.findUniqueOrThrow({ where: { name: 'ADMIN_CABANG' } });
  adminCabangRoleId = admin.id;
}

beforeAll(async () => {
  await ensureRoles();
  // Start from a known-good state: apply the real matrix.
  await seedRbac({ log: silent });
}, 60_000);

afterAll(async () => {
  // Remove the throwaway key and re-apply the matrix, so no probe row survives.
  await prisma.roleMenuGrant.deleteMany({ where: { menu: FAKE_MENU } });
  await seedRbac({ log: silent });
  await prisma.$disconnect();
}, 60_000);

describe('RBAC matrix seeder — reconciliation', () => {
  it('deletes a revoked write flag and an unregistered menu key', async () => {
    // `settings` IS granted to ADMIN_CABANG, but read-only. A canCreate flag here
    // is a revocation the matrix must undo (upsert alone would keep it).
    await prisma.roleMenuGrant.upsert({
      where: { roleId_menu: { roleId: adminCabangRoleId, menu: 'settings' } },
      create: { roleId: adminCabangRoleId, menu: 'settings', canRead: true, canCreate: true },
      update: { canCreate: true },
    });

    // A key that is not in MENU_KEYS at all — it can never match a guard.
    await prisma.roleMenuGrant.create({
      data: { roleId: adminCabangRoleId, menu: FAKE_MENU, canRead: true },
    });

    // Sanity: both bogus rows exist BEFORE the seeder runs.
    expect(
      await prisma.roleMenuGrant.count({ where: { roleId: adminCabangRoleId, menu: FAKE_MENU } })
    ).toBe(1);
    expect(
      (
        await prisma.roleMenuGrant.findUniqueOrThrow({
          where: { roleId_menu: { roleId: adminCabangRoleId, menu: 'settings' } },
        })
      ).canCreate
    ).toBe(true);

    await seedRbac({ log: silent });

    // The revoked write flag is back to the matrix value.
    const settings = await prisma.roleMenuGrant.findUniqueOrThrow({
      where: { roleId_menu: { roleId: adminCabangRoleId, menu: 'settings' } },
    });
    expect(settings.canRead).toBe(true);
    expect(settings.canCreate).toBe(false);
    expect(settings.canUpdate).toBe(false);
    expect(settings.canDelete).toBe(false);

    // The unregistered key is GONE.
    expect(
      await prisma.roleMenuGrant.count({ where: { roleId: adminCabangRoleId, menu: FAKE_MENU } })
    ).toBe(0);
  }, 60_000);

  it('leaves every matrix row present with exactly the matrix flags', async () => {
    for (const entry of RBAC_MATRIX) {
      const role = await prisma.role.findUniqueOrThrow({ where: { name: entry.role } });
      const rows = await prisma.roleMenuGrant.findMany({ where: { roleId: role.id } });

      // SUPER_ADMIN: no rows at all — is_super bypasses the grant lookup.
      expect(rows).toHaveLength(entry.grants.length);

      for (const grant of entry.grants) {
        const row = rows.find((candidate) => candidate.menu === grant.menu);
        expect(row, `${entry.role} / ${grant.menu} is missing`).toBeDefined();
        expect({
          menu: row?.menu,
          canRead: row?.canRead,
          canCreate: row?.canCreate,
          canUpdate: row?.canUpdate,
          canDelete: row?.canDelete,
        }).toEqual({
          menu: grant.menu,
          canRead: grant.canRead,
          canCreate: grant.canCreate,
          canUpdate: grant.canUpdate,
          canDelete: grant.canDelete,
        });
      }
    }
  }, 60_000);

  it('gives PUSAT_AUDITOR read on every menu and zero write flags', async () => {
    const role = await prisma.role.findUniqueOrThrow({ where: { name: 'PUSAT_AUDITOR' } });
    const rows = await prisma.roleMenuGrant.findMany({ where: { roleId: role.id } });

    expect(rows).toHaveLength(MENU_KEYS.length);
    expect(rows.map((row) => row.menu).sort()).toEqual([...MENU_KEYS].sort());

    for (const row of rows) {
      expect(row.canRead, `${row.menu} must be readable`).toBe(true);
      expect(row.canCreate, `${row.menu} must not be creatable`).toBe(false);
      expect(row.canUpdate, `${row.menu} must not be updatable`).toBe(false);
      expect(row.canDelete, `${row.menu} must not be deletable`).toBe(false);
    }
  }, 60_000);

  it('is a no-op on a second run and passes verification', async () => {
    const second = await seedRbac({ log: silent });
    expect(second.created).toBe(0);
    expect(second.updated).toBe(0);
    expect(second.deleted).toBe(0);

    const verification = await verifyRbac({ log: silent });
    expect(verification.problems).toEqual([]);
    expect(verification.ok).toBe(true);
  }, 60_000);
});
