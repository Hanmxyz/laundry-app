/**
 * Seeder — roles, branches, users and the Phase 3A global catalogue
 * (units, categories, services incl. stock-tracked ITEM services). Idempotent.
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


// ── Phase 3A — global catalogue master data ─────────────────────────────────
// Units, categories and services are GLOBAL tables (no branch_id) and
// every price is set by the central office. Each block upserts on `code`, so a
// re-run reconciles drifted values instead of duplicating rows.

interface SeedUnit {
  code: string;
  name: string;
}

const UNITS: SeedUnit[] = [
  { code: 'KG', name: 'Kilogram' },
  { code: 'PCS', name: 'Pieces' },
  { code: 'METER', name: 'Meter' },
];

interface SeedCategory {
  code: string;
  name: string;
  description: string;
}

const CATEGORIES: SeedCategory[] = [
  { code: 'CUCIAN', name: 'Cucian', description: 'Laundry services (wash, dry, iron)' },
  {
    code: 'AKSESORIS',
    name: 'Aksesoris',
    description: 'Accessories and consumables sold at the counter',
  },
];

interface SeedService {
  code: string;
  name: string;
  unitType: 'KG' | 'ITEM' | 'COIN' | 'SASET' | 'LOAD' | 'JERIGEN';
  category: 'SELF_SERVICE' | 'FULL_SERVICE' | 'EXPRESS';
  price: string;
  description: string;
}

/** The exact service set from the source workbook the project was derived from. */
const SERVICES: SeedService[] = [
  {
    code: 'CK-LIPAT',
    name: 'Cuci Kering Lipat',
    unitType: 'KG',
    category: 'FULL_SERVICE',
    price: '7000.00',
    description: 'Wash, dry and fold by weight',
  },
  {
    code: 'CUCI',
    name: 'Cuci Saja',
    unitType: 'LOAD',
    category: 'SELF_SERVICE',
    price: '5000.00',
    description: 'Wash only, self service',
  },
  {
    code: 'KERING',
    name: 'Kering Saja',
    unitType: 'LOAD',
    category: 'SELF_SERVICE',
    price: '4000.00',
    description: 'Dry only, self service',
  },
  {
    code: 'CK',
    name: 'Cuci Kering',
    unitType: 'LOAD',
    category: 'SELF_SERVICE',
    price: '6000.00',
    description: 'Wash and dry, self service',
  },
  {
    code: 'STRIKA',
    name: 'Setrika',
    unitType: 'KG',
    category: 'FULL_SERVICE',
    price: '5000.00',
    description: 'Ironing only, by weight',
  },
  {
    code: 'BEDCOVER',
    name: 'Bed Cover',
    unitType: 'ITEM',
    category: 'FULL_SERVICE',
    price: '25000.00',
    description: 'Per piece',
  },
  {
    code: 'SELIMUT',
    name: 'Selimut Tebal',
    unitType: 'ITEM',
    category: 'FULL_SERVICE',
    price: '30000.00',
    description: 'Thick blanket, per piece',
  },
  {
    code: 'KOIN',
    name: 'Tambah Koin',
    unitType: 'COIN',
    category: 'SELF_SERVICE',
    price: '5000.00',
    description: 'Additional self-service coin',
  },
  {
    code: 'EXPRESS-CK',
    name: 'Cuci Kering Lipat Express',
    unitType: 'KG',
    category: 'EXPRESS',
    price: '12000.00',
    description: 'Wash, dry and fold with express turnaround',
  },
];

interface SeedItemService {
  code: string;
  name: string;
  price: string;
  minStock: number;
  description: string;
}

/**
 * The counter accessories (soap/softener/plastic bags). Wave 5: these are no
 * longer a separate product catalogue — they are SERVICES with category ITEM
 * and `tracksStock: true`, so a sale moves stock through the order module and
 * the branch's shelf count lives in `branch_stocks` keyed by service id.
 */
const ITEM_SERVICES: SeedItemService[] = [
  {
    // Codes match the rows the app already created in production (`SABUN`,
    // `DOWNY`, `KRESEK`). The old `ACC-*` prefix was a leftover from the
    // retired `products` table; because the upsert key is `code`, re-running
    // the seed with that prefix would have created a SECOND Sabun row instead
    // of reconciling the existing one, orphaning its stock ledger.
    code: 'SABUN',
    name: 'Sabun',
    price: '2000.00',
    minStock: 5,
    description: 'Laundry soap sachet, sold at the counter',
  },
  {
    code: 'DOWNY',
    name: 'Downy',
    price: '1000.00',
    minStock: 10,
    description: 'Fabric softener sachet, sold at the counter',
  },
  {
    code: 'KRESEK',
    name: 'Kresek',
    price: '2000.00',
    minStock: 20,
    description: 'Plastic bag, sold at the counter',
  },
];

async function seedUnits(): Promise<number> {
  console.log('\n-- Units --');
  for (const unit of UNITS) {
    await prisma.unit.upsert({
      where: { code: unit.code },
      update: { name: unit.name },
      create: { code: unit.code, name: unit.name, status: 'ACTIVE' },
    });
    console.log(`  unit ${unit.code.padEnd(10)} ${unit.name}`);
  }
  console.log(`  units: ${UNITS.length} (${UNITS.map((u) => u.code).join(', ')})`);
  return UNITS.length;
}

async function seedCategories(): Promise<number> {
  console.log('\n-- Categories --');
  for (const category of CATEGORIES) {
    await prisma.category.upsert({
      where: { code: category.code },
      update: { name: category.name, description: category.description },
      create: {
        code: category.code,
        name: category.name,
        description: category.description,
        status: 'ACTIVE',
      },
    });
    console.log(`  category ${category.code.padEnd(12)} ${category.name}`);
  }
  console.log(
    `  categories: ${CATEGORIES.length} (${CATEGORIES.map((c) => c.code).join(', ')})`
  );
  return CATEGORIES.length;
}

async function seedServices(): Promise<number> {
  console.log('\n-- Services (central price list) --');
  for (const service of SERVICES) {
    await prisma.service.upsert({
      where: { code: service.code },
      // Prices are reconciled on re-run: the central office owns them.
      update: {
        name: service.name,
        unitType: service.unitType,
        category: service.category,
        price: service.price,
        description: service.description,
      },
      create: {
        code: service.code,
        name: service.name,
        unitType: service.unitType,
        category: service.category,
        price: service.price,
        description: service.description,
        isActive: true,
      },
    });
    console.log(
      `  service ${service.code.padEnd(12)} ${service.name.padEnd(28)} ` +
        `${service.unitType.padEnd(5)} ${service.category.padEnd(13)} ${service.price}`
    );
  }
  console.log(`  services: ${SERVICES.length}`);
  return SERVICES.length;
}

async function seedItemServices(): Promise<number> {
  console.log('\n-- Item services (stock-tracked accessories) --');
  for (const item of ITEM_SERVICES) {
    await prisma.service.upsert({
      where: { code: item.code },
      // Prices and thresholds are reconciled on re-run: the central office owns
      // them. `tracksStock` is a design flag and is also reconciled.
      update: {
        name: item.name,
        unitType: 'SASET',
        category: 'ITEM',
        price: item.price,
        tracksStock: true,
        minStock: item.minStock,
        description: item.description,
      },
      create: {
        code: item.code,
        name: item.name,
        unitType: 'SASET',
        category: 'ITEM',
        price: item.price,
        tracksStock: true,
        minStock: item.minStock,
        description: item.description,
        isActive: true,
      },
    });
    console.log(
      `  item ${item.code.padEnd(12)} ${item.name.padEnd(10)} price=${item.price} minStock=${item.minStock}`
    );
  }
  console.log(`  item services: ${ITEM_SERVICES.length} (category ITEM, tracksStock=true)`);
  return ITEM_SERVICES.length;
}

// ── Phase 3B — branch-owned master data ─────────────────────────────────────
// Customers and employees BELONG to a branch (`branch_id` NOT NULL), so every
// row below is seeded PER BRANCH and the unique key is `(branch_id, code)`.
// Two branches deliberately share the code `CUST-001` and `EMP-001`: that is
// the whole point of a per-branch namespace, and it also proves the composite
// unique constraint is what is actually enforcing uniqueness.
//
// BR-CENTRAL is skipped on purpose. It is the central office (`is_central`),
// not an operating shop, so it has no customers and no shift staff.

/** Branch codes that are operating shops — never the central office. */
const OPERATING_BRANCHES = ['BR-ISTIQOMAH', 'BR-PAITON'] as const;

interface SeedCustomer {
  code: string;
  name: string;
  phone: string;
  address: string;
}

/** Identical codes across branches, different people — per-branch namespace. */
const CUSTOMERS: SeedCustomer[] = [
  {
    code: 'CUST-001',
    name: 'Siti Aminah',
    phone: '081234567890',
    address: 'Jl. Raya Paiton No. 12',
  },
  {
    code: 'CUST-002',
    name: 'Budi Santoso',
    phone: '081298765432',
    address: 'Jl. Merdeka No. 45',
  },
  {
    code: 'CUST-003',
    name: 'Dewi Lestari',
    phone: '085712345678',
    address: 'Jl. Diponegoro No. 8',
  },
];

interface SeedEmployee {
  code: string;
  name: string;
  phone: string;
  position: string;
  joinedAt: string;
}

/**
 * The real shift staff from the source shift logs (Rina = shift 1,
 * Yanti = shift 3, Kartini = shift 2). They are EMPLOYEES, not users: only the
 * branch admin has a login, and putting a password on every operator would
 * turn the HR list into an auth table.
 */
const EMPLOYEES: SeedEmployee[] = [
  {
    code: 'EMP-001',
    name: 'Rina',
    phone: '081211112222',
    position: 'Operator Shift 1',
    joinedAt: '2024-01-15',
  },
  {
    code: 'EMP-002',
    name: 'Yanti',
    phone: '081233334444',
    position: 'Operator Shift 3',
    joinedAt: '2024-03-01',
  },
  {
    code: 'EMP-003',
    name: 'Kartini',
    phone: '081255556666',
    position: 'Operator Shift 2',
    joinedAt: '2024-06-10',
  },
];

async function seedCustomers(branchIds: Map<string, number>): Promise<number> {
  console.log('\n-- Customers (per branch) --');
  let written = 0;

  for (const branchCode of OPERATING_BRANCHES) {
    const branchId = branchIds.get(branchCode);
    if (branchId === undefined) throw new Error(`Branch ${branchCode} was not created`);

    for (const customer of CUSTOMERS) {
      // `branchId_code` is the composite unique: the same code in another
      // branch is a DIFFERENT row, which is exactly what we want here.
      await prisma.customer.upsert({
        where: { branchId_code: { branchId, code: customer.code } },
        update: {
          name: customer.name,
          phone: customer.phone,
          address: customer.address,
        },
        create: {
          branchId,
          code: customer.code,
          name: customer.name,
          phone: customer.phone,
          address: customer.address,
          status: 'ACTIVE',
        },
      });
      written += 1;
    }

    console.log(
      `  ${branchCode.padEnd(14)} customers: ` +
        CUSTOMERS.map((c) => c.code).join(', ')
    );
  }

  console.log(`  customers: ${written} rows across ${OPERATING_BRANCHES.length} branches`);
  return written;
}

async function seedEmployees(branchIds: Map<string, number>): Promise<number> {
  console.log('\n-- Employees (per branch, no login accounts) --');
  let written = 0;

  for (const branchCode of OPERATING_BRANCHES) {
    const branchId = branchIds.get(branchCode);
    if (branchId === undefined) throw new Error(`Branch ${branchCode} was not created`);

    for (const employee of EMPLOYEES) {
      await prisma.employee.upsert({
        where: { branchId_code: { branchId, code: employee.code } },
        update: {
          name: employee.name,
          phone: employee.phone,
          position: employee.position,
          joinedAt: new Date(employee.joinedAt),
        },
        create: {
          branchId,
          code: employee.code,
          name: employee.name,
          phone: employee.phone,
          position: employee.position,
          joinedAt: new Date(employee.joinedAt),
          status: 'ACTIVE',
        },
      });
      written += 1;
    }

    console.log(
      `  ${branchCode.padEnd(14)} employees: ` +
        EMPLOYEES.map((e) => `${e.code}=${e.name}`).join(', ')
    );
  }

  console.log(`  employees: ${written} rows across ${OPERATING_BRANCHES.length} branches`);
  return written;
}

/**
 * Opening shelf counts per branch, keyed by service code.
 *
 * Taken from the handwritten shift sheet's `Stok` column. Istiqomah uses the
 * sheet's real figures; Paiton gets a plausible first count so both branches have
 * a non-empty matrix to exercise.
 */
const OPENING_STOCK: Record<string, Record<string, number>> = {
  'BR-ISTIQOMAH': { SABUN: 149, DOWNY: 276, KRESEK: 8 },
  'BR-PAITON': { SABUN: 40, DOWNY: 60, KRESEK: 10 },
};

/**
 * Phase 4 — opening shelf counts, entered manually per branch.
 *
 * The numbers come from the handwritten shift sheet's `Stok` column for the
 * first shift of the day (Sabun 149, Downy 276, Kresek 8 for the shop that sheet
 * belongs to). They are OPENING balances: a first count, not a restock.
 *
 * IDEMPOTENT, AND DELIBERATELY SO: a row that already exists is left ALONE. Once
 * a branch has counted its shelf, re-running the seed must never overwrite a real
 * count with the fixture number — otherwise `npm run db:seed` would quietly
 * corrupt live stock and leave history that contradicts itself.
 */
async function seedBranchStocks(branchIds: Map<string, number>): Promise<number> {
  console.log('\n-- Branch stock (manual opening counts) --');
  let created = 0;

  for (const [branchCode, counts] of Object.entries(OPENING_STOCK)) {
    const branchId = branchIds.get(branchCode);
    if (branchId === undefined) throw new Error(`Branch ${branchCode} was not created`);

    const shown: string[] = [];

    for (const [serviceCode, quantity] of Object.entries(counts)) {
      const service = await prisma.service.findUnique({ where: { code: serviceCode } });
      if (!service) throw new Error(`Service ${serviceCode} was not seeded`);

      const existing = await prisma.branchStock.findUnique({
        where: { branchId_serviceId: { branchId, serviceId: service.id } },
      });

      if (existing) {
        shown.push(`${serviceCode}=${existing.quantity} (kept)`);
        continue;
      }

      // Counter and its ledger row together: a count without history would be
      // exactly the kind of number nobody can audit.
      await prisma.$transaction(async (tx) => {
        await tx.branchStock.create({
          data: { branchId, serviceId: service.id, quantity },
        });

        if (quantity > 0) {
          await tx.stockMovement.create({
            data: {
              branchId,
              serviceId: service.id,
              type: 'OPENING',
              quantity,
              quantityBefore: 0,
              quantityAfter: quantity,
              note: 'Opening count from the handwritten shift sheet',
            },
          });
        }
      });

      created += 1;
      shown.push(`${serviceCode}=${quantity}`);
    }

    console.log(`  ${branchCode.padEnd(14)} ${shown.join(', ')}`);
  }

  console.log(
    `  branch stock: ${created} new counter(s); existing counts were not touched`
  );
  return created;
}

async function main(): Promise<void> {
  console.log('Seeding roles, branches, users and the Phase 3A catalogue — idempotent\n');

  const roleIds = await seedRoles();
  const branchIds = await seedBranches();

  await seedUnits();
  await seedCategories();
  await seedServices();
  await seedItemServices();

  // Phase 3B: branch-owned master data. Seeded AFTER branches exist (they need
  // real branch ids) and only for the operating shops.
  await seedCustomers(branchIds);
  await seedEmployees(branchIds);
  await seedBranchStocks(branchIds);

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
