// Shared Vitest config. Each package's vitest.config.mts extends it. It is .mts
// because packages are CommonJS, so their dist/index.js bundle runs in place.
//
//   import { defineConfig, mergeConfig } from 'vitest/config';
//   import shared from '../../vitest.shared.ts';
//
//   export default mergeConfig(shared, defineConfig({}));
//
// mergeConfig concatenates arrays, so a package can add to `include` but not
// narrow it. Change test selection here, for every package at once.

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Jest-style globals (describe, it, expect, vi), so converted tests need no imports.
    globals: true,
    include: ['src/**/*.test.ts'],
  },
});
