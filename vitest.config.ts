import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Phase 0 has no test files yet. Keep the verification gate green instead of
    // failing the run with "No test files found"; real tests arrive in Phase 1.
    passWithNoTests: true,
    // Every suite talks to the SAME dev database, and several of them assert
    // global aggregates (coin movements, branch stock) that a sibling suite
    // mutates at the same time. Run the files one at a time so `npm test` is
    // deterministic instead of failing at random in whichever suite lost the
    // race. Costs ~70s; a gate that lies costs more.
    fileParallelism: false,
  },
});
