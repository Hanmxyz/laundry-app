import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Phase 0 has no test files yet. Keep the verification gate green instead of
    // failing the run with "No test files found"; real tests arrive in Phase 1.
    passWithNoTests: true,
  },
});
