import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.int-spec.ts'],
    // Integration tests boot real containers with Testcontainers.
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
