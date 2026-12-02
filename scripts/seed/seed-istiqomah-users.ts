/* Seed the Android app's `Pengguna` fixture rows as backend users.

Mapping (Room `Pengguna` -> laundry-api `users`):
- Peran.OWNER  -> SUPER_ADMIN (central, branch NULL)
- Peran.STAFF  -> KASIR (branch-scoped)
- username     -> email <username>@istiqomah.local (users login with email)
- password     -> bcrypt-hashed (never stored plaintext)
- shift column -> NOT carried: the backend has no user->shift link; the
  nota's shift is resolved server-side from the Jakarta clock
- branch 3 (Bagas) does not exist in the seed branches -> he lands on
  BR-PAITON (user decision) and stays INACTIVE

Idempotent: an existing email is reported and left untouched, exactly like
`ensureUser` in src/seed.ts. Run with the dev server or prisma client ready:
`npx tsx scripts/seed/seed-istiqomah-users.ts`
*/
import { PrismaClient } from '@prisma/client';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import bcrypt from 'bcrypt';
import dotenv from 'dotenv';

// Prisma 7 requires a driver adapter; mirror src/config/database.ts (a plain
// DSN string cannot carry allowPublicKeyRetrieval for MySQL 8 auth).
dotenv.config();

function createPrismaClient(): PrismaClient {
  const url = new URL(process.env.DATABASE_URL!);
  const adapter = new PrismaMariaDb({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    connectionLimit: 10,
  });
  return new PrismaClient({ adapter, log: ['warn', 'error'] });
}

const prisma = createPrismaClient();
const BCRYPT_ROUNDS = 10;

type UserSpec = {
  name: string;
  username: string;
  password: string;
  roleName: 'SUPER_ADMIN' | 'KASIR';
  branchCode: string | null;
  isActive: boolean;
};

const USERS: UserSpec[] = [
  { name: 'Pak Istiqomah', username: 'owner', password: 'owner', roleName: 'SUPER_ADMIN', branchCode: null, isActive: true },
  { name: 'Rina', username: 'rina', password: 'kasir', roleName: 'KASIR', branchCode: 'BR-ISTIQOMAH', isActive: true },
  { name: 'Dewi', username: 'dewi', password: 'kasir', roleName: 'KASIR', branchCode: 'BR-PAITON', isActive: true },
  { name: 'Sari', username: 'sari', password: 'kasir', roleName: 'KASIR', branchCode: 'BR-ISTIQOMAH', isActive: true },
  // branch 3 does not exist in the backend seed -> BR-PAITON fallback, inactive
  { name: 'Bagas', username: 'bagas', password: 'kasir', roleName: 'KASIR', branchCode: 'BR-PAITON', isActive: false },
];

async function main(): Promise<void> {
  const roles = new Map(
    (await prisma.role.findMany({ select: { id: true, name: true } })).map((r) => [r.name, r.id])
  );
  const branches = new Map(
    (await prisma.branch.findMany({ select: { id: true, code: true } })).map((b) => [b.code, b.id])
  );

  for (const u of USERS) {
    const email = `${u.username}@istiqomah.local`;
    const roleId = roles.get(u.roleName);
    if (roleId === undefined) throw new Error(`Role ${u.roleName} not found — run npm run db:seed first`);

    const branchId = u.branchCode === null ? null : branches.get(u.branchCode);
    if (u.branchCode !== null && branchId === undefined) {
      throw new Error(`Branch ${u.branchCode} not found — run npm run db:seed first`);
    }

    const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existing) {
      console.log(`  exists   ${email} (id=${existing.id})`);
      continue;
    }

    const created = await prisma.user.create({
      data: {
        name: u.name,
        email,
        password: await bcrypt.hash(u.password, BCRYPT_ROUNDS),
        roleId,
        branchId,
        status: u.isActive ? 'ACTIVE' : 'INACTIVE',
      },
      select: { id: true },
    });
    console.log(`  created  ${email} (id=${created.id}) ${u.roleName} ${u.branchCode ?? 'central'} ${u.isActive ? 'ACTIVE' : 'INACTIVE'}`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
