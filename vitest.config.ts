import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    // Loads .env (if present) so tests see PG_ADMIN_URL and MONGODB_URL.
    setupFiles: ['src/env.ts'],
  },
});
