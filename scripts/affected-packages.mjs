// Lists the Action packages a change affects, split by whether their tests need
// an Octopus Server. test.yml runs its local-tests and server-tests matrices over
// them.
//
//   node scripts/affected-packages.mjs --base <ref>   changes since the merge base of <ref> and HEAD
//   node scripts/affected-packages.mjs --all          every package
//
// Prints {"local":[...],"server":[...]}. In GitHub Actions it also writes `local`
// and `server` to $GITHUB_OUTPUT as JSON arrays.
//
// Rules, from "Change detection" in the project plan:
//
// - An Action package is affected if anything under packages/<name>/ changed.
// - Every package is affected if anything outside packages/ changed (root config,
//   lockfile, workflows, scripts), or if a shared package changed. A shared
//   package is one without an action.yml, such as test-fixtures.
// - .release-please-manifest.json doesn't count. Every release PR changes it
//   alongside its own package.
// - Dependencies between sibling Actions aren't tracked. The nightly run tests
//   every package, which catches interactions.
//
// A package declares that its tests need a server in its package.json:
//
//   "octopusTest": { "server": true }

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

/** Files that never affect a package, even though they are outside packages/. */
const IGNORED_FILES = new Set(['.release-please-manifest.json']);

/**
 * @typedef {object} Package
 * @property {string} name The directory under packages/, which is also the distribution repository name.
 * @property {boolean} isAction Whether it has an action.yml. Packages without one are shared.
 * @property {boolean} server Whether its tests need an Octopus Server.
 */

/**
 * @typedef {object} Affected
 * @property {string[]} local Affected Actions whose tests don't need a server.
 * @property {string[]} server Affected Actions whose tests need a server.
 */

/**
 * @param {string} root The repository root.
 * @returns {Package[]}
 */
export function listPackages(root) {
  const packagesDir = join(root, 'packages');
  if (!existsSync(packagesDir)) return [];

  return readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(packagesDir, entry.name, 'package.json')))
    .map((entry) => {
      const dir = join(packagesDir, entry.name);
      /** @type {{ octopusTest?: { server?: unknown } }} */
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      return {
        name: entry.name,
        isAction: existsSync(join(dir, 'action.yml')),
        server: manifest.octopusTest?.server === true,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * @param {Package[]} packages Every package in the repository.
 * @param {string[] | 'all'} changedFiles Changed paths relative to the root, or 'all' to treat every package as affected.
 * @returns {Affected}
 */
export function affectedPackages(packages, changedFiles) {
  const actions = packages.filter((pkg) => pkg.isAction);
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));

  let affected = actions;
  if (changedFiles !== 'all' && !changedFiles.some((file) => affectsAll(file, byName))) {
    const changedPackages = new Set(changedFiles.map(packageOf));
    affected = actions.filter((pkg) => changedPackages.has(pkg.name));
  }

  return {
    local: affected.filter((pkg) => !pkg.server).map((pkg) => pkg.name),
    server: affected.filter((pkg) => pkg.server).map((pkg) => pkg.name),
  };
}

/**
 * @param {string} file
 * @returns {string | undefined} The package directory the file is in, if any.
 */
function packageOf(file) {
  return /^packages\/([^/]+)\//.exec(file)?.[1];
}

/**
 * @param {string} file
 * @param {Map<string, Package>} byName
 */
function affectsAll(file, byName) {
  if (IGNORED_FILES.has(file)) return false;

  const name = packageOf(file);
  if (name === undefined) return true;

  // A shared package, or a package that no longer exists. We can't tell what a
  // deleted package was, so test everything.
  const pkg = byName.get(name);
  return pkg === undefined || !pkg.isAction;
}

/**
 * @param {string} root
 * @param {string} base
 * @returns {string[] | 'all'} The files changed since the merge base of base and HEAD, or 'all' if there is no merge base.
 */
function changedFilesSince(root, base) {
  /** @param {string[]} args */
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  let mergeBase;
  try {
    mergeBase = git(['merge-base', base, 'HEAD']).trim();
  } catch {
    // For example, the first push of a branch (base is all zeros) or a force push.
    console.error(`::warning::No merge base between ${base} and HEAD, so every package counts as affected.`);
    return 'all';
  }

  // --no-renames lists both sides of a rename, so moving a file out of a package affects it.
  return git(['diff', '--name-only', '--no-renames', '-z', mergeBase, 'HEAD'])
    .split('\0')
    .filter((file) => file !== '');
}

function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      all: { type: 'boolean', default: false },
    },
  });
  if (values.all === (values.base !== undefined)) {
    console.error('Usage: node scripts/affected-packages.mjs (--base <ref> | --all)');
    process.exit(2);
  }

  const root = join(import.meta.dirname, '..');
  const changedFiles = values.base === undefined ? 'all' : changedFilesSince(root, values.base);
  const affected = affectedPackages(listPackages(root), changedFiles);

  console.log(JSON.stringify(affected));

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `local=${JSON.stringify(affected.local)}\nserver=${JSON.stringify(affected.server)}\n`,
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    /** @param {string[]} names */
    const list = (names) => (names.length === 0 ? 'none' : names.map((name) => `\`${name}\``).join(', '));
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Affected packages\n\n- Local tests: ${list(affected.local)}\n- Server tests: ${list(affected.server)}\n`,
    );
  }
}

if (import.meta.main) {
  main();
}
