// The file-content half of scripts/convert-package.sh. The shell script moves
// and deletes files with git, and calls this for everything that reads or
// writes what's inside them:
//
//   node scripts/lib/convert-package.mjs entry <package> <moves.tsv>
//   node scripts/lib/convert-package.mjs apply <package> <moves.tsv> <deletes.txt> <notes.json>
//   node scripts/lib/convert-package.mjs todo <package> <notes.json> <todo.md> [<build.log>]
//
// `entry` prints the file the old build bundled, which moves to src/index.ts.
// `apply` runs from the monorepo root after the moves. moves.tsv has one
// `<old path>\t<new path>` line per moved file, relative to imported/<package>
// and packages/<package>. deletes.txt has one deleted path per line. The
// imported files are read from HEAD, which still has them. `apply` records
// everything it couldn't do in notes.json, and `todo` turns that into the TODO
// file.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, posix } from 'node:path';

const IMPORT_DIR = 'imported';
const PACKAGES_DIR = 'packages';
const RELEASE_PLEASE_CONFIG = 'release-please-config.json';
const RELEASE_PLEASE_MANIFEST = '.release-please-manifest.json';
// README images live once, in the monorepo's assets/. A distribution
// repository only has the distributed files, so a README can't load an image
// from its own repository.
const ASSETS_DIR = 'assets';
const ASSETS_URL = 'https://github.com/OctopusDeploy/github-actions/raw/main/assets';

// devDependencies the monorepo root replaces: the old build, lint, format and
// Jest toolchain. Everything else is hoisted, so a devDependency nobody
// anticipated survives instead of vanishing. One the bundled code imports
// moves to dependencies instead: see checkBundledImports.
const DROPPED_DEV_DEPENDENCIES = new Set([
  '@eslint/eslintrc',
  '@eslint/js',
  '@jest/globals',
  '@stylistic/eslint-plugin',
  '@types/jest',
  '@types/node',
  '@typescript-eslint/eslint-plugin',
  '@typescript-eslint/parser',
  '@typescript-eslint/utils',
  '@vercel/ncc',
  'cross-env',
  'esbuild',
  'eslint',
  'eslint-config-prettier',
  'eslint-import-resolver-typescript',
  'eslint-plugin-github',
  'eslint-plugin-import',
  'eslint-plugin-jest',
  'eslint-plugin-prettier',
  'eslint-plugin-unused-imports',
  'globals',
  'jest',
  'jest-circus',
  'jest-expect-message',
  'jest-extended',
  'jest-junit',
  'prettier',
  'rimraf',
  'ts-jest',
  'ts-node',
  'typescript',
  'typescript-eslint',
]);

// Jest settings and the Vitest setting that does the same. Vitest calls
// resetMocks mockReset, and ignores a resetMocks key without a word.
/** @type {Record<string, string>} */
const CARRIED_JEST_SETTINGS = {
  testTimeout: 'testTimeout',
  clearMocks: 'clearMocks',
  resetMocks: 'mockReset',
  restoreMocks: 'restoreMocks',
};

// What a reset mock does differs: Jest's returns undefined, Vitest's goes back
// to the implementation it was created with.
const RESET_DIFFERENCE =
  "Vitest resets a mock to the implementation it was created with, where Jest's returns `undefined`. Check no test relies on that.";

// Jest settings the monorepo replaces: ts-jest and its ESM plumbing, which
// Vitest doesn't need, reporters, coverage, and test selection, which
// vitest.shared.ts does for every package.
const REPLACED_JEST_SETTINGS = new Set([
  'collectCoverage',
  'collectCoverageFrom',
  'coverageDirectory',
  'coverageReporters',
  'displayName',
  'extensionsToTreatAsEsm',
  'globals',
  'moduleFileExtensions',
  'preset',
  'reporters',
  'testEnvironment',
  'testMatch',
  'testRunner',
  'transform',
  'transformIgnorePatterns',
  'verbose',
]);

// The moduleNameMapper ts-jest needs for ESM, mapping './x.js' to './x'. Vitest
// resolves that itself. Any other mapping is reported.
const ESM_ONLY_MODULE_NAME_MAPPER = JSON.stringify({ '^(\\.{1,2}/.*)\\.js$': '$1' });

// jest.<name> calls that are vi.<name> in Vitest, with the same arguments.
const SAME_NAME_JEST_CALLS = [
  'advanceTimersByTime',
  'clearAllMocks',
  'clearAllTimers',
  'fn',
  'isMockFunction',
  'mocked',
  'resetAllMocks',
  'restoreAllMocks',
  'runAllTimers',
  'runOnlyPendingTimers',
  'spyOn',
  'useFakeTimers',
  'useRealTimers',
];

// jest.<type> types and their Vitest names, imported from 'vitest'.
/** @type {Record<string, string>} */
const JEST_TYPES = {
  Mock: 'Mock',
  MockedClass: 'MockedClass',
  MockedFunction: 'MockedFunction',
  MockedObject: 'MockedObject',
  Mocked: 'Mocked',
  SpyInstance: 'MockInstance',
};

// @types/jest's jest.Mock<R, A>, jest.SpyInstance<R, A> and jest.fn<R, A>()
// take a return type and an argument list. Vitest's take one function type, so
// with type arguments they're left, and reported.
const TYPE_ARGUMENTS_DIFFER = new Set(['Mock', 'SpyInstance']);

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']);
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.mts', '.cts', '.json', '/index.ts', '/index.js'];

// An import of a package, not a relative or absolute path.
const BARE_IMPORT = /(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"])([^'"./][^'"]*)\2/g;
// `import type` and `export type`, which esbuild drops and ESLint doesn't check.
const TYPE_ONLY_IMPORT = /\b(?:import|export)\s+type\b[^;'"]*?\bfrom\s*(['"])[^'"]*\1/g;

/**
 * @typedef {{ file: string, line: number, text: string, why: string }} Finding
 * @typedef {{
 *   package: string,
 *   version: string,
 *   tagVersion: string | null,
 *   server: boolean,
 *   serverReason: string,
 *   hasUnitTests: boolean,
 *   hasIntegrationTests: boolean,
 *   entry: string,
 *   jest: Finding[],
 *   jestSettings: string[],
 *   jestDifferences: string[],
 *   runtimeDevDependencies: { dependency: string, version: string, file: string }[],
 *   undeclaredImports: { dependency: string, file: string }[],
 *   imports: Finding[],
 *   readmeLinks: Finding[],
 *   readmeUses: Finding[],
 *   annotated: number,
 *   images: number,
 *   integrationFiles: string[],
 *   workflowTests: { file: string, steps: number }[],
 *   overrides: string | null,
 *   hoisted: string[],
 *   rootWins: string[],
 *   releasePlease: string,
 * }} Notes
 * @typedef {{
 *   name?: string,
 *   version?: string,
 *   license?: string,
 *   scripts?: Record<string, string>,
 *   dependencies?: Record<string, string>,
 *   devDependencies?: Record<string, string>,
 *   overrides?: unknown,
 *   jest?: Record<string, unknown>,
 * }} PackageJson
 */

// ----------------------------------------------------------------- helpers --

/** @param {string} path */
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/**
 * @param {string} path
 * @param {unknown} value
 */
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');

/**
 * Reads a file as it is at HEAD, before the conversion moved or deleted it.
 * @param {string} path
 * @returns {string | null}
 */
function readAtHead(path) {
  try {
    return execFileSync('git', ['show', `HEAD:${path}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

/**
 * @template T
 * @param {Record<string, T>} object
 * @returns {Record<string, T>}
 */
const sortKeys = (object) => Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)));

/**
 * Escapes a string for use as a literal inside a RegExp.
 * @param {string} text
 */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

/**
 * @param {string} from
 * @param {string} to
 */
function relativeSpecifier(from, to) {
  const relative = posix.relative(posix.dirname(from), to);
  return relative.startsWith('.') ? relative : `./${relative}`;
}

/**
 * Compares two x.y.z versions.
 * @param {string} a
 * @param {string} b
 */
function compareVersions(a, b) {
  const [pa, pb] = [a, b].map((version) => version.split('.').map(Number));
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

// ------------------------------------------------------------------- entry --

/**
 * @param {string} name
 * @param {string} movesFile
 */
function printEntry(name, movesFile) {
  console.log(oldEntry(readOldManifest(`${IMPORT_DIR}/${name}`), readMoves(movesFile)));
}

/** @param {string} movesFile */
function readMoves(movesFile) {
  return new Map(
    readFileSync(movesFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => /** @type {[string, string]} */ (line.split('\t'))),
  );
}

/**
 * @param {string} sourceDir
 * @returns {PackageJson}
 */
function readOldManifest(sourceDir) {
  const text = readAtHead(`${sourceDir}/package.json`);
  if (text === null) throw new Error(`${sourceDir}/package.json isn't in HEAD.`);
  return JSON.parse(text);
}

// ------------------------------------------------------------------- apply --

/**
 * @param {string} name
 * @param {string} movesFile
 * @param {string} deletesFile
 * @param {string} notesFile
 */
function apply(name, movesFile, deletesFile, notesFile) {
  const sourceDir = `${IMPORT_DIR}/${name}`;
  const targetDir = `${PACKAGES_DIR}/${name}`;

  const moves = readMoves(movesFile);
  const deletes = new Set(readFileSync(deletesFile, 'utf8').split('\n').filter(Boolean));

  const oldManifest = readOldManifest(sourceDir);
  if (!oldManifest.version) throw new Error(`${sourceDir}/package.json has no version.`);

  /** @type {Notes} */
  const notes = {
    package: name,
    version: oldManifest.version,
    tagVersion: null,
    server: false,
    serverReason: '',
    hasUnitTests: false,
    hasIntegrationTests: false,
    entry: '',
    jest: [],
    jestSettings: [],
    jestDifferences: [],
    runtimeDevDependencies: [],
    undeclaredImports: [],
    imports: [],
    readmeLinks: [],
    readmeUses: [],
    annotated: 0,
    images: 0,
    integrationFiles: [],
    workflowTests: [],
    overrides: oldManifest.overrides === undefined ? null : JSON.stringify(oldManifest.overrides),
    hoisted: [],
    rootWins: [],
    releasePlease: '',
  };

  const codeFiles = [...moves].filter(([, to]) => CODE_EXTENSIONS.has(extname(to)));

  for (const [from, to] of codeFiles) {
    const path = `${targetDir}/${to}`;
    const original = readFileSync(path, 'utf8');
    let source = rewriteRelativeImports(original, from, to, moves, deletes, notes);
    source = rewriteJest(source, to, notes);
    if (source !== original) writeFileSync(path, source);
  }

  const testFiles = [...moves.values()].filter((path) => path.endsWith('.test.ts'));
  const integrationTests = testFiles.filter((path) => path.startsWith('src/__tests__/integration/'));
  notes.hasIntegrationTests = integrationTests.length > 0;
  notes.hasUnitTests = testFiles.length > integrationTests.length;
  notes.integrationFiles = [...moves.values()].filter((path) => path.startsWith('src/__tests__/integration/'));

  // A package's tests need a server if its integration tests talk to one.
  const serverSignals = ['OCTOPUS_TEST_URL', 'OCTOPUS_URL', '@octopusdeploy/api-client'];
  for (const path of notes.integrationFiles) {
    const source = readFileSync(`${targetDir}/${path}`, 'utf8');
    const signal = serverSignals.find((candidate) => source.includes(candidate));
    if (signal) {
      notes.server = true;
      notes.serverReason = `${path} uses \`${signal}\``;
      break;
    }
  }
  if (!notes.server) {
    notes.serverReason = notes.hasIntegrationTests
      ? 'no integration test uses `OCTOPUS_TEST_URL`, `OCTOPUS_URL` or `@octopusdeploy/api-client`'
      : 'it has no integration tests';
  }

  notes.entry = /** @type {string} */ (moves.get(oldEntry(oldManifest, moves)));
  checkBundledImports(oldManifest, targetDir, codeFiles, notes);

  const jestConfig = readJestConfig(sourceDir, oldManifest, notes);
  generatePackageFiles(name, targetDir, oldManifest, jestConfig, moves, notes);
  hoistDevDependencies(oldManifest, notes);
  registerReleasePlease(name, targetDir, notes);
  annotateReadme(name, targetDir, moves, deletes, notes);
  findWorkflowTests(sourceDir, deletes, notes);

  writeJson(notesFile, notes);
}

/**
 * Points each relative import at the same file as before. Each import is
 * resolved against the file's old location in the old tree, and rewritten
 * relative to the new location of both files. It never guesses: an import
 * that doesn't resolve is left as it is, and reported.
 *
 * @param {string} source
 * @param {string} from old path, relative to imported/<package>
 * @param {string} to new path, relative to packages/<package>
 * @param {Map<string, string>} moves
 * @param {Set<string>} deletes
 * @param {Notes} notes
 */
function rewriteRelativeImports(source, from, to, moves, deletes, notes) {
  const pattern =
    /(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\b(?:jest|vi)\.(?:mock|doMock|unmock|requireActual|requireMock|importActual)\s*\(\s*)(['"])(\.\.?(?:\/[^'"]*)?)\2/g;
  const known = new Set([...moves.keys(), ...deletes]);

  return source.replace(pattern, (match, prefix, quote, specifier, offset) => {
    const target = posix.normalize(posix.join(posix.dirname(from), specifier));
    const suffix = RESOLVE_SUFFIXES.find((candidate) => known.has(target + candidate));
    const line = source.slice(0, offset).split('\n').length;
    if (suffix === undefined) {
      notes.imports.push({ file: to, line, text: specifier, why: "doesn't resolve to an imported file" });
      return match;
    }
    const resolved = target + suffix;
    const moved = moves.get(resolved);
    if (moved === undefined) {
      notes.imports.push({
        file: to,
        line,
        text: specifier,
        why: `imports \`${resolved}\`, which the conversion deletes`,
      });
      return match;
    }
    // Keep the specifier's form: the extension or /index that resolving it
    // added wasn't in it, so it's left off the new one too.
    const newTarget = suffix ? moved.slice(0, -suffix.length) : moved;
    const rewritten = relativeSpecifier(to, newTarget);
    if (rewritten === specifier) return match;
    console.log(`  import  ${to}:${line}  '${specifier}' -> '${rewritten}'`);
    return `${prefix}${quote}${rewritten}${quote}`;
  });
}

/**
 * Rewrites the Jest calls and types that have a Vitest equivalent with the same
 * meaning, and reports every other `jest.` it finds.
 *
 * @param {string} source
 * @param {string} path
 * @param {Notes} notes
 */
function rewriteJest(source, path, notes) {
  let result = source;

  // These keep working, but a reset mock behaves differently afterwards.
  source.split('\n').forEach((text, index) => {
    const reset = text.match(/\bjest\.resetAllMocks\b|\.mockReset\b/);
    if (reset) notes.jestDifferences.push(`\`${path}:${index + 1}\`: \`${reset[0]}\`. ${RESET_DIFFERENCE}`);
  });

  // import { jest, describe } from '@jest/globals' -> import { vi, describe } from 'vitest'
  result = result.replace(
    /import\s*\{([^}]*)\}\s*from\s*(['"])@jest\/globals\2/g,
    (_match, names, quote) => `import {${names.replace(/\bjest\b/g, 'vi')}} from ${quote}vitest${quote}`,
  );

  // jest.setTimeout(n) sets the timeout for the rest of the file, like this.
  // An argument with parentheses in it is left, and reported.
  result = result.replace(/\bjest\.setTimeout\(([^()]*)\)/g, 'vi.setConfig({ testTimeout: $1 })');

  // Type arguments differ, as for jest.Mock below, so a call with them stays.
  for (const call of SAME_NAME_JEST_CALLS) {
    result = result.replace(new RegExp(`\\bjest\\.${call}\\b(?!\\s*<)`, 'g'), `vi.${call}`);
  }

  // jest.mock('x') with no factory automocks the module, like vi.mock('x'). A
  // factory, or requireActual, works differently in Vitest, so those stay.
  if (!/\bjest\.(requireActual|requireMock)\b/.test(result)) {
    result = result.replace(/\bjest\.mock\((\s*(['"])[^'"]+\2\s*)\)/g, 'vi.mock($1)');
  }

  /** @type {Set<string>} */
  const types = new Set();
  result = result.replace(/\bjest\.(\w+)\b(\s*<)?/g, (match, name, typeArguments = '') => {
    const vitestName = JEST_TYPES[name];
    if (vitestName === undefined || (typeArguments && TYPE_ARGUMENTS_DIFFER.has(name))) return match;
    types.add(vitestName);
    return vitestName + typeArguments;
  });
  if (types.size > 0) {
    result = `import type { ${[...types].sort().join(', ')} } from 'vitest';\n${result}`;
  }

  if (result !== source) console.log(`  vitest  ${path}`);

  result.split('\n').forEach((text, index) => {
    const call = text.match(/\bjest\.(\w+)(\s*<)?/);
    if (call) {
      const why = call[2]
        ? `\`jest.${call[1]}<…>\`, whose Vitest equivalent takes one function type, such as \`Mock<(id: string) => number>\``
        : `\`jest.${call[1]}\``;
      notes.jest.push({ file: path, line: index + 1, text: text.trim(), why });
    }
    const module = text.match(/(?:from|import|require\()\s*['"](jest-[\w-]+|@jest\/[\w-]+)['"]/);
    if (module) notes.jest.push({ file: path, line: index + 1, text: text.trim(), why: `\`${module[1]}\`` });
  });

  return result;
}

/**
 * The file the old build bundled, relative to imported/<package>: the one its
 * esbuild command names, or src/index.ts, or src/main.ts.
 * @param {PackageJson} manifest
 * @param {Map<string, string>} moves
 */
function oldEntry(manifest, moves) {
  const scripts = Object.values(manifest.scripts ?? {}).join(' ');
  const named = scripts.match(/\besbuild\s+(src\/[\w./-]+\.ts)\b/)?.[1];
  for (const candidate of [named, 'src/index.ts', 'src/main.ts']) {
    if (candidate && moves.has(candidate)) return candidate;
  }
  throw new Error(
    "Can't find the entry point: no esbuild entry in the old scripts, and no src/index.ts or src/main.ts.",
  );
}

/**
 * Checks the packages the bundled code imports against the old dependencies.
 * The old repositories bundled everything into dist/, so a runtime import
 * could be a devDependency, or not declared at all and installed only because
 * another dependency needs it. Here ESLint only lets bundled code import the
 * package's own dependencies. A devDependency moves to dependencies, at the
 * same version. An undeclared one is reported, since its version isn't known.
 * @param {PackageJson} manifest
 * @param {string} targetDir
 * @param {[string, string][]} codeFiles
 * @param {Notes} notes
 */
function checkBundledImports(manifest, targetDir, codeFiles, notes) {
  const devDependencies = manifest.devDependencies ?? {};
  const dependencies = manifest.dependencies ?? {};
  /** @type {Map<string, string>} */
  const found = new Map();
  for (const [, to] of codeFiles) {
    // The same split as eslint.config.mjs's devDependencyFiles.
    if (to.split('/').includes('__tests__') || to.endsWith('.test.ts')) continue;
    const source = readFileSync(`${targetDir}/${to}`, 'utf8').replace(TYPE_ONLY_IMPORT, '');
    for (const match of source.matchAll(BARE_IMPORT)) {
      const parts = match[3].split('/');
      const dependency = match[3].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
      if (dependency.startsWith('node:') || builtinModules.includes(dependency)) continue;
      if (!Object.hasOwn(dependencies, dependency) && !found.has(dependency)) found.set(dependency, to);
    }
  }
  for (const [dependency, file] of [...found].sort(([a], [b]) => a.localeCompare(b))) {
    if (Object.hasOwn(devDependencies, dependency)) {
      notes.runtimeDevDependencies.push({ dependency, version: devDependencies[dependency], file });
    } else {
      notes.undeclaredImports.push({ dependency, file });
    }
  }
}

/**
 * Reads the old Jest config, from package.json or jest.config.js, flattening a
 * single project.
 * @param {string} sourceDir
 * @param {PackageJson} manifest
 * @param {Notes} notes
 * @returns {Record<string, unknown>}
 */
function readJestConfig(sourceDir, manifest, notes) {
  /** @type {Record<string, unknown>} */
  let config = manifest.jest ?? {};
  const file = readAtHead(`${sourceDir}/jest.config.js`);
  if (file !== null) {
    // It's the repository's own config, and it's plain CommonJS.
    const dir = mkdtempSync(join(tmpdir(), 'convert-package-'));
    try {
      writeFileSync(join(dir, 'jest.config.cjs'), file);
      config = { ...config, ...createRequire(join(dir, 'x.cjs'))('./jest.config.cjs') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const projects = config.projects;
  // A project can also be a path to another config, which is reported instead.
  if (Array.isArray(projects) && projects.length === 1 && typeof projects[0] === 'object' && projects[0] !== null) {
    config = { ...Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'projects')), ...projects[0] };
  }
  for (const [key, value] of Object.entries(config)) {
    if (Object.hasOwn(CARRIED_JEST_SETTINGS, key) || REPLACED_JEST_SETTINGS.has(key)) continue;
    if (key === 'setupFiles' || key === 'setupFilesAfterEnv') continue;
    if (key === 'moduleNameMapper' && JSON.stringify(value) === ESM_ONLY_MODULE_NAME_MAPPER) continue;
    notes.jestSettings.push(`\`${key}\`: \`${JSON.stringify(value)}\``);
  }
  if (config.testEnvironment !== undefined && config.testEnvironment !== 'node') {
    notes.jestSettings.push(`\`testEnvironment\`: \`${JSON.stringify(config.testEnvironment)}\``);
  }
  return config;
}

/**
 * Writes package.json, tsconfig.json and vitest.config.mts.
 * @param {string} name
 * @param {string} targetDir
 * @param {PackageJson} oldManifest
 * @param {Record<string, unknown>} jestConfig
 * @param {Map<string, string>} moves
 * @param {Notes} notes
 */
function generatePackageFiles(name, targetDir, oldManifest, jestConfig, moves, notes) {
  /** @type {Record<string, string>} */
  const scripts = {
    build: `esbuild ${notes.entry} --bundle --platform=node --target=node24 --format=cjs --outfile=dist/index.js`,
    typecheck: 'tsc --noEmit',
    test: notes.hasIntegrationTests ? "vitest run --exclude 'src/__tests__/integration/**'" : 'vitest run',
  };
  if (notes.hasIntegrationTests) scripts['test:integration'] = 'vitest run src/__tests__/integration';

  // Versions unchanged, so the Action ships what it shipped. The devDependencies
  // the bundled code imports join them.
  const moved = notes.runtimeDevDependencies;
  const dependencies =
    moved.length === 0
      ? (oldManifest.dependencies ?? {})
      : sortKeys({
          ...oldManifest.dependencies,
          ...Object.fromEntries(moved.map(({ dependency, version }) => [dependency, version])),
        });

  const manifest = {
    name,
    version: oldManifest.version,
    license: oldManifest.license ?? 'Apache-2.0',
    type: 'commonjs',
    ...(notes.server ? { octopusTest: { server: true } } : {}),
    scripts,
    dependencies,
  };
  writeJson(`${targetDir}/package.json`, manifest);

  writeJson(`${targetDir}/tsconfig.json`, {
    extends: '../../tsconfig.base.json',
    include: ['src', 'vitest.config.mts'],
  });

  /** @type {string[]} */
  const testSettings = [];
  const setupFiles = [jestConfig.setupFiles, jestConfig.setupFilesAfterEnv]
    .flatMap((files) => (Array.isArray(files) ? files : []))
    .map(String);
  /** @type {string[]} */
  const vitestSetupFiles = [];
  for (const file of setupFiles) {
    const local = posix.normalize(file.replace(/^<rootDir>\//, ''));
    const moved = moves.get(local);
    if (moved) vitestSetupFiles.push(moved);
    else notes.jestSettings.push(`setup file \`${file}\``);
  }
  if (vitestSetupFiles.length > 0) {
    testSettings.push(`setupFiles: [${vitestSetupFiles.map((file) => `'${file}'`).join(', ')}],`);
  }
  for (const [jestKey, vitestKey] of Object.entries(CARRIED_JEST_SETTINGS)) {
    if (jestConfig[jestKey] !== undefined) testSettings.push(`${vitestKey}: ${JSON.stringify(jestConfig[jestKey])},`);
  }
  if (jestConfig.resetMocks === true) {
    notes.jestDifferences.push(`Jest's \`resetMocks\` is \`mockReset\` in \`vitest.config.mts\`. ${RESET_DIFFERENCE}`);
  }

  const vitestConfig =
    testSettings.length === 0
      ? `import { defineConfig, mergeConfig } from 'vitest/config';
import shared from '../../vitest.shared.ts';

export default mergeConfig(shared, defineConfig({}));
`
      : `import { defineConfig, mergeConfig } from 'vitest/config';
import shared from '../../vitest.shared.ts';

export default mergeConfig(
  shared,
  defineConfig({
    test: {
${testSettings.map((setting) => `      ${setting}`).join('\n')}
    },
  }),
);
`;
  writeFileSync(`${targetDir}/vitest.config.mts`, vitestConfig);

  console.log(`  package.json      ${name}@${oldManifest.version}, ${notes.server ? 'server tests' : 'no server'}`);
  console.log(
    `  dependencies      ${
      Object.entries(manifest.dependencies)
        .map(([dependency, version]) => `${dependency}@${version}`)
        .join(', ') || 'none'
    } (versions unchanged)`,
  );
  if (moved.length > 0) {
    console.log(
      `  from devDeps      ${moved.map(({ dependency }) => dependency).join(', ')}: the bundled code imports them`,
    );
  }
  console.log(`  build entry       ${notes.entry}`);
  console.log(`  vitest.config.mts ${testSettings.length === 0 ? 'shared config only' : testSettings.join(' ')}`);
}

/**
 * Hoists the old devDependencies to the root, except the toolchain the root
 * replaces and the ones that moved to dependencies. Where the root already has
 * one, the root's version wins.
 * @param {PackageJson} oldManifest
 * @param {Notes} notes
 */
function hoistDevDependencies(oldManifest, notes) {
  /** @type {PackageJson & { devDependencies: Record<string, string> }} */
  const root = readJson('package.json');
  const runtime = new Set(notes.runtimeDevDependencies.map(({ dependency }) => dependency));
  for (const [dependency, version] of Object.entries(oldManifest.devDependencies ?? {})) {
    if (DROPPED_DEV_DEPENDENCIES.has(dependency) || runtime.has(dependency)) continue;
    const pinned = root.devDependencies[dependency];
    if (pinned !== undefined) {
      if (pinned !== version) notes.rootWins.push(`\`${dependency}\`: root has ${pinned}, the package had ${version}`);
      continue;
    }
    root.devDependencies[dependency] = version;
    notes.hoisted.push(`${dependency}@${version}`);
  }
  root.devDependencies = sortKeys(root.devDependencies);
  writeJson('package.json', root);
  console.log(`  hoisted           ${notes.hoisted.join(', ') || 'none'}`);
  if (notes.rootWins.length > 0) console.log(`  root wins         ${notes.rootWins.length} devDependency version(s)`);
}

/**
 * Adds the package to the Release Please config and manifest. The manifest
 * starts at the last release, the highest <package>-vX.Y.Z tag, so Release
 * Please finds it.
 * @param {string} name
 * @param {string} targetDir
 * @param {Notes} notes
 */
function registerReleasePlease(name, targetDir, notes) {
  const prefix = `${name}-v`;
  const tags = execFileSync('git', ['tag', '--list', `${prefix}*`], { encoding: 'utf8' })
    .split('\n')
    .map((tag) => tag.slice(prefix.length))
    .filter((version) => /^\d+\.\d+\.\d+$/.test(version))
    .sort(compareVersions);
  notes.tagVersion = tags.at(-1) ?? null;

  if (!existsSync(RELEASE_PLEASE_CONFIG) || !existsSync(RELEASE_PLEASE_MANIFEST)) {
    notes.releasePlease = `\`${RELEASE_PLEASE_CONFIG}\` or \`${RELEASE_PLEASE_MANIFEST}\` doesn't exist yet`;
    console.log(`  release please    not registered: ${RELEASE_PLEASE_CONFIG} or the manifest is missing`);
    return;
  }

  /** @type {{ 'release-type'?: string, packages?: Record<string, Record<string, unknown>> }} */
  const config = readJson(RELEASE_PLEASE_CONFIG);
  config.packages = sortKeys({
    ...config.packages,
    [targetDir]: {
      component: name,
      ...(config['release-type'] ? {} : { 'release-type': 'node' }),
      'extra-files': ['README.md'],
    },
  });
  writeJson(RELEASE_PLEASE_CONFIG, config);

  const version = notes.tagVersion ?? notes.version;
  writeJson(RELEASE_PLEASE_MANIFEST, sortKeys({ ...readJson(RELEASE_PLEASE_MANIFEST), [targetDir]: version }));
  notes.releasePlease = `registered at ${version}`;
  console.log(`  release please    ${targetDir} at ${version}`);
}

/**
 * Marks each of the README's own `uses: OctopusDeploy/<package>@vN` lines for
 * Release Please, points its images at the monorepo's assets/, and reports
 * links to files the conversion deletes.
 * @param {string} name
 * @param {string} targetDir
 * @param {Map<string, string>} moves
 * @param {Set<string>} deletes
 * @param {Notes} notes
 */
function annotateReadme(name, targetDir, moves, deletes, notes) {
  const path = `${targetDir}/README.md`;
  if (!existsSync(path)) return;
  const escaped = escapeRegExp(name);
  const own = new RegExp(`uses:\\s*['"]?OctopusDeploy/${escaped}@v\\d+(?![\\d.])`);
  const ownAnyVersion = new RegExp(`OctopusDeploy/${escaped}@`);
  const lines = readFileSync(path, 'utf8').split('\n');

  const annotated = lines.map((line, index) => {
    line = rewriteImages(line, index, notes);
    if (line.includes('x-release-please-')) return line;
    if (own.test(line)) {
      notes.annotated += 1;
      return `${line.trimEnd()} # x-release-please-major`;
    }
    if (ownAnyVersion.test(line)) {
      notes.readmeUses.push({ file: 'README.md', line: index + 1, text: line.trim(), why: 'not a `@vN` reference' });
    }
    return line;
  });
  writeFileSync(path, annotated.join('\n'));
  console.log(`  README.md         ${notes.annotated} line(s) marked # x-release-please-major`);
  console.log(`  README.md         ${notes.images} image(s) pointed at ${ASSETS_URL}`);

  // Links to files beside the README, which the conversion deletes or moves.
  annotated.forEach((line, index) => {
    for (const match of line.matchAll(/(?:\]\(|src=")(?:\.\/)?([\w][\w./-]*)(?:#[^)"]*)?[)"]/g)) {
      const target = match[1];
      if (/^(https?|mailto):/.test(target) || target.includes('://')) continue;
      if (deletes.has(target) || [...deletes].some((file) => file.startsWith(`${target}/`))) {
        notes.readmeLinks.push({ file: 'README.md', line: index + 1, text: target, why: 'deleted by the conversion' });
      } else if (moves.has(target) && moves.get(target) !== target) {
        notes.readmeLinks.push({
          file: 'README.md',
          line: index + 1,
          text: target,
          why: `moved to \`${moves.get(target)}\``,
        });
      }
    }
  });
}

/**
 * Points an image in assets/, in any OctopusDeploy repository or beside the
 * README, at the monorepo's copy. One the monorepo doesn't have is reported.
 * @param {string} line
 * @param {number} index
 * @param {Notes} notes
 */
function rewriteImages(line, index, notes) {
  const image =
    /(?<=\]\(|src=")(?:https:\/\/github\.com\/OctopusDeploy\/[\w.-]+\/(?:raw|blob)\/[\w.-]+\/|https:\/\/raw\.githubusercontent\.com\/OctopusDeploy\/[\w.-]+\/[\w.-]+\/|\.\/)?assets\/([\w.-]+)(?:\?raw=true)?(?=[)"])/g;
  return line.replace(image, (url, file) => {
    if (!existsSync(`${ASSETS_DIR}/${file}`)) {
      // One beside the README is reported as deleted, with the other links.
      if (!url.startsWith('https:')) return url;
      notes.readmeLinks.push({
        file: 'README.md',
        line: index + 1,
        text: url,
        why: `not in the monorepo's \`${ASSETS_DIR}/\``,
      });
      return url;
    }
    notes.images += 1;
    return `${ASSETS_URL}/${file}`;
  });
}

/**
 * Finds the old repository's workflow tests: the deleted workflows with steps
 * that run the Action from the repository (`uses: ./`).
 * @param {string} sourceDir
 * @param {Set<string>} deletes
 * @param {Notes} notes
 */
function findWorkflowTests(sourceDir, deletes, notes) {
  for (const file of [...deletes].filter((path) => /^\.github\/workflows\/.*\.ya?ml$/.test(path)).sort()) {
    const source = readAtHead(`${sourceDir}/${file}`) ?? '';
    const steps = source.split('\n').filter((line) => /^\s*(-\s+)?uses:\s*['"]?\.\/?['"]?\s*$/.test(line)).length;
    if (steps > 0) notes.workflowTests.push({ file, steps });
  }
}

// -------------------------------------------------------------------- todo --

/**
 * @param {string} name
 * @param {string} notesFile
 * @param {string} todoFile
 * @param {string | undefined} buildLog
 */
function todo(name, notesFile, todoFile, buildLog) {
  /** @type {Notes} */
  const notes = readJson(notesFile);
  const at = (/** @type {Finding} */ finding) => `\`${finding.file}:${finding.line}\``;
  /** @type {string[]} */
  const sections = [];
  /**
   * @param {string} heading
   * @param {string[]} items
   */
  const section = (heading, items) => {
    if (items.length > 0) sections.push(`## ${heading}\n\n${items.map((item) => `- [ ] ${item}`).join('\n')}\n`);
  };

  section('Jest calls and settings to finish by hand', [
    ...notes.jest.map((finding) => `${at(finding)}: ${finding.why}, in \`${finding.text}\``),
    ...notes.jestSettings.map((setting) => `Jest setting ${setting} isn't carried over to \`vitest.config.mts\`.`),
    ...notes.jestDifferences,
  ]);

  section('Imports', [...notes.imports.map((finding) => `${at(finding)}: \`'${finding.text}'\` ${finding.why}.`)]);

  if (buildLog !== undefined) {
    const tail = existsSync(buildLog) ? readFileSync(buildLog, 'utf8').trimEnd().split('\n').slice(-20).join('\n') : '';
    section('Build', [
      `\`npm run build -w ${name}\` failed, so \`dist/index.js\` is missing and \`check-dist\` fails until it builds. Its output ended with:\n\n  \`\`\`text\n${tail
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n')}\n  \`\`\``,
    ]);
  }

  /** @type {string[]} */
  const tests = [];
  if (notes.server) {
    tests.push(
      `Move the fixtures the integration tests create into a \`setup-fixtures\` script, with a \`teardown-fixtures\` script that deletes the Space, using \`packages/test-fixtures\` where it fits. Check these files: ${notes.integrationFiles.map((file) => `\`${file}\``).join(', ')}.`,
    );
  }
  tests.push(
    `Check \`octopusTest.server\`: the conversion set it to \`${notes.server}\`, because ${notes.serverReason}.`,
  );
  if (!notes.hasUnitTests) tests.push('Add a placeholder unit test, with a `TODO`, so the `static` job runs one.');
  if (!notes.hasIntegrationTests) {
    tests.push(
      'Add a placeholder integration test in `src/__tests__/integration/`, with a `TODO`, and a `test:integration` script.',
    );
  }
  for (const { file, steps } of notes.workflowTests) {
    tests.push(
      `Port the workflow test in the old repository's \`${file}\` (${steps} step(s) with \`uses: ./\`) to \`packages/${name}/workflow-test/action.yml\`: a composite action that declares a \`fixtures\` input, with each \`uses: ./packages/${name}\` on its own line.`,
    );
  }
  if (notes.workflowTests.length > 0) {
    tests.push(
      `Run \`npm run smoke-tests:generate\`, and commit \`packages/${name}/smoke-test/action.yml\` and the \`.github/actions/\` dispatchers it updates.`,
      `Add \`smoke-test/action.yml\` to \`packages/${name}\`'s \`extra-files\` in \`release-please-config.json\`, so a release that bumps the major updates it.`,
    );
  } else {
    tests.push(
      "The old repository had no workflow test, so there's nothing to port. Don't add a placeholder: CI skips a package without one. List it on the test-gap ticket below.",
    );
  }
  tests.push('Raise or update the Linear ticket for the missing test levels (step 17).');
  section('Tests', tests);

  /** @type {string[]} */
  const readme = [
    'Add the banner at the top: source, issues and PRs live in [`OctopusDeploy/github-actions`](https://github.com/OctopusDeploy/github-actions).',
  ];
  if (notes.annotated === 0) {
    readme.push(
      `Mark the README's own \`uses: OctopusDeploy/${name}@vN\` lines with \`# x-release-please-major\`: none was found.`,
    );
  }
  readme.push(
    ...notes.readmeUses.map(
      (finding) => `${at(finding)}: \`${finding.text}\` is ${finding.why}, so it isn't marked for Release Please.`,
    ),
    ...notes.readmeLinks.map((finding) => `${at(finding)}: links to \`${finding.text}\`, ${finding.why}.`),
  );
  readme.push(`In the root \`README.md\`, change this Action's Source to a link to \`packages/${name}\`.`);
  section('README', readme);

  /** @type {string[]} */
  const release = [];
  if (!notes.releasePlease.startsWith('registered')) {
    release.push(
      `Register the package with Release Please: ${notes.releasePlease}. Run the conversion again once it does, or add it by hand.`,
    );
  }
  if (notes.tagVersion === null) {
    release.push(`No \`${name}-vX.Y.Z\` tag was found, so Release Please will treat the whole history as unreleased.`);
  } else if (notes.tagVersion !== notes.version) {
    release.push(
      `The last release tag is \`${name}-v${notes.tagVersion}\`, but \`package.json\` has ${notes.version}. Release Please starts from ${notes.tagVersion}.`,
    );
  }
  section('Release', release);

  section('Dependencies', [
    ...(notes.overrides === null
      ? []
      : [
          `The old \`package.json\` had \`overrides\`: \`${notes.overrides}\`. npm only reads them from the root \`package.json\`, so decide whether the root needs them.`,
        ]),
    ...notes.runtimeDevDependencies.map(
      ({ dependency, version, file }) =>
        `\`${dependency}\` was a devDependency, but \`${file}\` imports it, so it's in \`dependencies\` now, at the same version (${version}). Check it belongs there.`,
    ),
    ...notes.undeclaredImports.map(
      ({ dependency, file }) =>
        `\`${file}\` imports \`${dependency}\`, which the old \`package.json\` didn't declare: it was installed only because another dependency needs it. Add it to \`dependencies\`, at the version the old \`dist/\` bundled, or ESLint fails.`,
    ),
    ...notes.rootWins.map((entry) => `${entry}. Check the package works with the root's version.`),
    'Remove what Knip found that step 2 left behind, if anything.',
  ]);

  section('Lint', [
    `Fix the ESLint errors the step 10 pull request left in the imported code, which its description lists. \`npm run lint:check\` fails until they're fixed. Fix them here, by hand: the step 10 commit is hidden from \`git blame\`, so it holds only tool output.`,
  ]);

  section('Finish', [
    '`npm run all` passes.',
    'Give the PR a `feat:` title, which drives the minor release.',
    `Delete this file.`,
  ]);

  const text = `# ${name}: what the conversion left

Written by \`scripts/convert-package.sh\`. Do each item, then delete this file before the PR merges.

${sections.join('\n')}`;
  writeFileSync(todoFile, text);
  console.log(`  ${todoFile}`);
}

// -------------------------------------------------------------------- main --

const [command, ...args] = process.argv.slice(2);
try {
  // The same rule as convert-package.sh, since the name ends up in paths and
  // patterns.
  if (args[0] !== undefined && !/^[a-z0-9][a-z0-9-]*$/.test(args[0])) {
    throw new Error(`Package name must be lowercase letters, digits and hyphens, got: ${args[0]}`);
  }
  if (command === 'entry' && args.length === 2) {
    printEntry(args[0], args[1]);
  } else if (command === 'apply' && args.length === 4) {
    apply(args[0], args[1], args[2], args[3]);
  } else if (command === 'todo' && (args.length === 3 || args.length === 4)) {
    todo(args[0], args[1], args[2], args[3]);
  } else {
    console.error('Usage: convert-package.mjs entry <package> <moves.tsv>');
    console.error('       convert-package.mjs apply <package> <moves.tsv> <deletes.txt> <notes.json>');
    console.error('       convert-package.mjs todo <package> <notes.json> <todo.md> [<build.log>]');
    process.exit(2);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
