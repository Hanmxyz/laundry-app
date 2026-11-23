import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { env } from './env';

declare global {
  // eslint-disable-next-line no-var
  var __prisma: PrismaClient | undefined;
}

function createPrismaClient(): PrismaClient {
  // Pass a mariadb pool config object instead of the raw DSN string: MySQL 8
  // uses caching_sha2_password, and the driver needs allowPublicKeyRetrieval:true
  // for the first-auth RSA key exchange. A plain DSN string cannot carry that
  // flag, so the pool silently times out on every acquire.
  const url = new URL(env.DATABASE_URL);
  const adapter = new PrismaMariaDb({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.replace(/^\//, ''),
    allowPublicKeyRetrieval: true,
    connectionLimit: 10,
  });
  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === 'production' ? ['error'] : ['warn', 'error'],
  });
}

// Reuse a single PrismaClient across hot-reloads (dev) so we don't exhaust DB
// connections when running with tsx watch.
export const prisma: PrismaClient = global.__prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== 'production') {
  global.__prisma = prisma;
}

export { Prisma };
