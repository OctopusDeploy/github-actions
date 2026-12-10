import { defineConfig, mergeConfig } from 'vitest/config';
import shared from '../../vitest.shared.ts';

export default mergeConfig(
  shared,
  defineConfig({
    test: {
      setupFiles: ['src/__tests__/test-setup.ts'],
      testTimeout: 10000,
      clearMocks: true,
    },
  }),
);
