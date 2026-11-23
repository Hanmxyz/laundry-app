import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx src/seed.ts',
  },
  datasource: {
    // Use process.env directly so `prisma generate` works in CI without a DB.
    url: process.env.DATABASE_URL ?? '',
  },
});
