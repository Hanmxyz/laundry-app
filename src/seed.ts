/**
 * Phase 1 seeder — roles, branches and users. Idempotent.
 *
 * Run:   npm run db:seed      (tsx src/seed.ts)
 *
 * IDEMPOTENCY: every write is an `upsert` keyed on a unique column, or a
 * findUnique-then-create. Re-running is safe — no duplicate-key error, no
 * duplicate rows, and no credential rotation (an existing user's stored password
 * hash is left untouched).
 *
 * PASSWORDS are never hardcoded here. They come from:
 *   SEED_SUPERADMIN_EMAIL     (default superadmin@laundry.local)
 *   SEED_SUPERADMIN_PASSWORD  (the SUPER_ADMIN account)
 *   SEED_ADMIN_PASSWORD       (the per-branch ADMIN_CABANG accounts)
 * The created account EMAILS are printed; the passwords never are.
 *
 * NOT SEEDED HERE — `role_menu_grants`. The grant matrix moved to its own
 * reconciling seeder (`scripts/rbac/seed-rbac.ts`, matrix in
 * `src/seed/rbac.ts`) because a grant table needs more than an upsert loop: a
 * row that was revoked in code has to be DELETED, or it survives forever. This
 * seeder therefore stops after roles, branches and users and tells the operator
 * which command to run next.
 *
 * ORDER MATTERS: this seeder creates the ROLES the RBAC seeder looks up, so run
 * `npm run db:seed` first, then `npm run rbac:seed`.
 */
import bcrypt from 'bcrypt';
import { prisma } from './config/database';
import { env } from './config/env';

const BCRYPT_ROUNDS = 10;

const SUPERADMIN_EMAIL = env.SEED_SUPERADMIN_EMAIL;
const SUPERADMIN_PASSWORD = env.SEED_SUPERADMIN_PASSWORD;
const BRANCH_ADMIN_PASSWORD = env.SEED_ADMIN_PASSWORD;

interface SeedRole {
  name: string;
  isSuper: boolean;
  scopeType: 'ALL' | 'BRANCH';
  isSystem: boolean;
}

const ROLES: SeedRole[] = [
  { name: 'SUPER_ADMIN', isSuper: true, scopeType: 'ALL', isSystem: true },
  // The read-only central-office monitor: sees every branch, granted no writes.
  { name: 'PUSAT_AUDITOR', isSuper: false, scopeType: 'ALL', isSystem: true },
  { name: 'ADMIN_CABANG', isSuper: false, scopeType: 'BRANCH', isSystem: true },
  { name: 'KASIR', isSuper: false, scopeType: 'BRANCH', isSystem: true },
  { name: 'GUDANG', isSuper: false, scopeType: 'BRANCH', isSystem: true },
];

interface SeedBranch {
  code: string;
  name: string;
  address: string;
  isCentral: boolean;
}

const BRANCHES: SeedBranch[] = [
  { code: 'BR-CENTRAL', name: 'Central Office', address: 'Central office', isCentral: true },
  { code: 'BR-ISTIQOMAH', name: 'Istiqomah', address: 'Istiqomah branch', isCentral: false },
  { code: 'BR-PAITON', name: 'Paiton', address: 'Paiton branch', isCentral: false },
];

/** Branch admins are seeded for the OPERATING branches only — see main(). */
const BRANCH_ADMIN_LOGINS: { branchCode: string; email: string; name: string }[] = [
  { branchCode: 'BR-ISTIQOMAH', email: 'admin.istiqomah@laundry.local', name: 'Admin Istiqomah' },
  { branchCode: 'BR-PAITON', email: 'admin.paiton@laundry.local', name: 'Admin Paiton' },
];

async function seedRoles(): Promise<Map<string, number>> {
  console.log('-- Roles --');
  const ids = new Map<string, number>();

  for (const role of ROLES) {
    const row = await prisma.role.upsert({
      where: { name: role.name },
      // `update` carries the same values as `create`, so a re-run also
      // reconciles a role whose flags drifted, not just a missing row.
      update: { isSuper: role.isSuper, scopeType: role.scopeType, isSystem: role.isSystem },
      create: {
        name: role.name,
        isSuper: role.isSuper,
        scopeType: role.scopeType,
        isSystem: role.isSystem,
      },
    });
    ids.set(role.name, row.id);
    console.log(`  role ${role.name.padEnd(14)} scope=${role.scopeType.padEnd(6)} isSuper=${role.isSuper}`);
  }

  return ids;
}

async function seedBranches(): Promise<Map<string, number>> {
  console.log('\n-- Branches --');
  const ids = new Map<string, number>();

  for (const branch of BRANCHES) {
    const row = await prisma.branch.upsert({
      where: { code: branch.code },
      update: { name: branch.name, address: branch.address, isCentral: branch.isCentral },
      create: {
        code: branch.code,
        name: branch.name,
        address: branch.address,
        isCentral: branch.isCentral,
        status: 'ACTIVE',
      },
    });
    ids.set(branch.code, row.id);
    console.log(`  branch ${branch.code.padEnd(14)} id=${row.id} ${branch.isCentral ? '(central)' : ''}`);
  }

  return ids;
}

/**
 * Create a user only when the email is free. An existing account is NEVER
 * updated here: re-running the seeder must not rotate a live credential.
 */
async function ensureUser(params: {
  email: string;
  name: string;
  password: string;
  roleId: number;
  branchId: number | null;
}): Promise<{ email: string; created: boolean }> {
  const existing = await prisma.user.findUnique({
    where: { email: params.email },
    select: { id: true },
  });

  if (existing) {
    return { email: params.email, created: false };
  }

  await prisma.user.create({
    data: {
      name: params.name,
      email: params.email,
      password: await bcrypt.hash(params.password, BCRYPT_ROUNDS),
      roleId: params.roleId,
      branchId: params.branchId,
      status: 'ACTIVE',
    },
  });

  return { email: params.email, created: true };
}

async function main(): Promise<void> {
  console.log('Seeding Phase 1 (roles, branches, users) — idempotent\n');

  const roleIds = await seedRoles();
  const branchIds = await seedBranches();

  console.log('\n-- Users --');
  const accounts: { email: string; created: boolean }[] = [];

  const superAdminRoleId = roleIds.get('SUPER_ADMIN');
  if (superAdminRoleId === undefined) throw new Error('SUPER_ADMIN role was not created');

  // The super admin has NO branch: it is the central office account.
  accounts.push(
    await ensureUser({
      email: SUPERADMIN_EMAIL,
      name: 'Super Admin',
      password: SUPERADMIN_PASSWORD,
      roleId: superAdminRoleId,
      branchId: null,
    })
  );

  const branchAdminRoleId = roleIds.get('ADMIN_CABANG');
  if (branchAdminRoleId === undefined) throw new Error('ADMIN_CABANG role was not created');

  // NOTE: BR-CENTRAL deliberately gets NO branch admin. It is the central office
  // (`is_central = true`), and an ADMIN_CABANG account is BRANCH-scoped — a
  // branch-scoped operator on the central row would be a contradiction. Base
  // data for the central office (services, prices) is super-admin territory.
  for (const login of BRANCH_ADMIN_LOGINS) {
    const branchId = branchIds.get(login.branchCode);
    if (branchId === undefined) {
      throw new Error(`Branch ${login.branchCode} was not created`);
    }
    accounts.push(
      await ensureUser({
        email: login.email,
        name: login.name,
        password: BRANCH_ADMIN_PASSWORD,
        roleId: branchAdminRoleId,
        branchId,
      })
    );
  }

  for (const account of accounts) {
    console.log(`  ${account.created ? 'created' : 'exists '}  ${account.email}`);
  }

  // Grants are NOT written here. The matrix lives in `src/seed/rbac.ts` and is
  // applied by `scripts/rbac/seed-rbac.ts`, which also RECONCILES: a grant that
  // was revoked in code is deleted, and a row whose menu key is not in
  // MENU_KEYS is deleted. Keeping a second, narrower copy of the matrix in this
  // file is exactly how the two drift apart.
  console.log('\n-- role_menu_grants --');
  console.log('  skipped: run `npx tsx scripts/rbac/seed-rbac.ts` (npm run rbac:seed) to apply the grant matrix.');

  console.log('\nSeed complete. Account emails:');
  for (const account of accounts) console.log(`  - ${account.email}`);
  console.log('Passwords are never printed. They come from SEED_SUPERADMIN_EMAIL,');
  console.log('SEED_SUPERADMIN_PASSWORD and SEED_ADMIN_PASSWORD.');
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (err) => {
    console.error('\nSeed FAILED:', err instanceof Error ? err.message : err);
    await prisma.$disconnect();
    process.exit(1);
  });
