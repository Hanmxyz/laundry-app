#!/usr/bin/env tsx
/**
 * RBAC grant-matrix seeder — CLI entry point.
 *
 *   npx tsx scripts/rbac/seed-rbac.ts            apply the matrix, then verify
 *   npx tsx scripts/rbac/seed-rbac.ts --dry-run  print the plan, write nothing
 *   npx tsx scripts/rbac/seed-rbac.ts --verify   verify only, write nothing
 *
 * The matrix and the reconciling implementation live in `src/seed/rbac.ts` so
 * that (a) the TypeScript build type-checks them under `rootDir: src` and (b) a
 * future RBAC screen can import the very same `RBAC_MATRIX` the seeder writes.
 * This file re-exports them, so it is still the one place an operator runs.
 *
 * APPLYING IS ALSO A RECONCILIATION: rows the matrix no longer grants are
 * deleted, and rows whose `menu` is not a registered key are deleted. A re-run
 * on an in-sync database writes nothing.
 */
import { prisma } from '../../src/config/database';
import { RBAC_MATRIX, RbacMatrixError, seedRbac, verifyRbac } from '../../src/seed/rbac';

export { RBAC_MATRIX, RbacMatrixError, seedRbac, verifyRbac };

async function main(): Promise<number> {
  const argv = new Set(process.argv.slice(2));
  const dryRun = argv.has('--dry-run');
  const verifyOnly = argv.has('--verify');

  if (verifyOnly) {
    const verification = await verifyRbac();
    return verification.ok ? 0 : 1;
  }

  const result = await seedRbac({ dryRun });

  if (dryRun) {
    console.log('\nDry run — nothing was written. Re-run without --dry-run to apply.');
    return 0;
  }

  if (result.staleKeys.length > 0) {
    console.log(`\nRemoved ${result.staleKeys.length} stale menu key(s): ${result.staleKeys.join(', ')}`);
  }

  console.log('\n-- verify --');
  const verification = await verifyRbac();
  return verification.ok ? 0 : 1;
}

const isEntrypoint = typeof require !== 'undefined' && require.main === module;

if (isEntrypoint) {
  main()
    .then(async (code) => {
      await prisma.$disconnect();
      process.exit(code);
    })
    .catch(async (error: unknown) => {
      console.error('\nRBAC seed FAILED:', error instanceof Error ? error.message : error);
      await prisma.$disconnect();
      process.exit(1);
    });
}
