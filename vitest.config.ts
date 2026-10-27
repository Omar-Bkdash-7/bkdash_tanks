import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Resolves the @bkdash/* path aliases declared in tsconfig.json.
  // Requires Vite 8, which ships this option.
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.spec.ts'],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.git/**',
      '**/*.int-spec.ts',
      '**/*.e2e-spec.ts',
    ],
  },
});
