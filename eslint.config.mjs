import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import eslint from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import prettier from 'eslint-config-prettier/flat';
import importX from 'eslint-plugin-import-x';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const root = import.meta.dirname;
const packagesDir = join(root, 'packages');

const packages = existsSync(packagesDir)
  ? readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(packagesDir, entry.name, 'package.json')))
      .map((entry) => entry.name)
  : [];

// Files that may import devDependencies. Everything else is bundled into dist/,
// so it may only import the package's own dependencies.
const devDependencyFiles = ['**/__tests__/**', '**/*.test.ts', '**/vitest.config.{ts,mts}'];

// Phantom-dependency rule. devDependencies are hoisted to the root, so a package
// can import anything installed there whether or not it declares it. This makes
// each package declare its runtime dependencies in its own package.json, and
// limits root devDependencies to tests and config.
/** @type {import('eslint').Linter.Config[]} */
const phantomDependencyConfigs = packages.map((name) => ({
  files: [`packages/${name}/**`],
  rules: {
    'import-x/no-extraneous-dependencies': [
      'error',
      {
        packageDir: [join(packagesDir, name), root],
        devDependencies: devDependencyFiles,
        optionalDependencies: false,
        peerDependencies: false,
      },
    ],
  },
}));

// tsconfig.base.json includes the Vitest globals types for every file, so tsc
// doesn't catch `describe` or `vi` in code that gets bundled. This does, before
// it reaches dist/ and fails at runtime.
/** @type {import('eslint').Linter.Config} */
const noTestGlobalsInBundledCode = {
  files: ['packages/**'],
  ignores: devDependencyFiles,
  rules: {
    'no-restricted-globals': [
      'error',
      ...Object.keys(globals.vitest).map((name) => ({
        name,
        message: 'Vitest globals are only available in tests.',
      })),
    ],
  },
};

export default defineConfig(
  globalIgnores(['**/dist/', '**/coverage/', 'imported/']),
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    plugins: { 'import-x': importX },
  },
  {
    files: ['*.{js,mjs,ts}', 'scripts/**'],
    rules: {
      'import-x/no-extraneous-dependencies': ['error', { packageDir: root, devDependencies: true }],
    },
  },
  ...phantomDependencyConfigs,
  noTestGlobalsInBundledCode,
  prettier,
);
