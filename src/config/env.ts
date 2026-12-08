import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3100),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(1),
  JWT_REFRESH_SECRET: z.string().min(1),
  // A cashier holds a phone for a whole shift, so the access token outlives the
  // shift instead of forcing a refresh every hour. The refresh token still
  // caps the session at 7 days from login.
  JWT_EXPIRES_IN: z.string().default('24h'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),

  // ── Seeder only (src/seed.ts) ──────────────────────────────────────────────
  // The two account passwords are NEVER hardcoded in the seeder: they are read
  // from the environment, with a dev-only default outside production. A real
  // environment must set both. `.env.example` carries placeholders only.
  SEED_SUPERADMIN_EMAIL: z.string().min(1).default('superadmin@laundry.local'),
  SEED_SUPERADMIN_PASSWORD: z.string().min(1).default('admin12345'),
  /** Password for the per-branch ADMIN_CABANG accounts created by the seeder. */
  SEED_ADMIN_PASSWORD: z.string().min(1).default('admin12345'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // Fail fast and loud: name the offending variables instead of letting the
  // process boot with `undefined` secrets and 401 every request later.
  console.error('Invalid environment variables:');
  console.error(JSON.stringify(parsed.error.flatten().fieldErrors, null, 2));
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
