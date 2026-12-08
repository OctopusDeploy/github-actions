// Generates the smoke tests from the packages' workflow tests:
//
//   node scripts/generate-smoke-tests.mjs           writes the generated files
//   node scripts/generate-smoke-tests.mjs --check   fails if they're out of date
//   node scripts/generate-smoke-tests.mjs --list [--package <name> [--major <n>]]
//
// A package's workflow test is a composite action, packages/<name>/workflow-test/action.yml,
// whose steps run `uses: ./packages/<name>`, the package as built in this
// checkout. Its smoke test, packages/<name>/smoke-test/action.yml, is the same
// file with those lines rewritten to `uses: OctopusDeploy/<name>@v<major>`, what
// consumers run. The major comes from the package's package.json. Each rewritten
// line ends with # x-release-please-major, and the file is in the package's
// extra-files, so a release PR that bumps the major updates it too.
//
// Other packages' `uses: ./packages/<other>` lines stay as they are, so a smoke
// test only checks the one published Action.
//
// `uses:` can't be an expression, so test.yml and smoke-test.yml can't name a
// package's test from their matrix. Instead they call a dispatcher, which this
// also generates, with a step for each package:
//
//   .github/actions/workflow-test/action.yml   runs a package's workflow test
//   .github/actions/smoke-test/action.yml      runs a package's smoke test
//
// A package can have no workflow test yet, as a missing test level. The
// workflow-test dispatcher passes for it with a notice. The smoke-test dispatcher
// still fails for it, because --list never names it.
//
// --list prints the packages with a smoke test, split like affected-packages.mjs
// into {"local":[...],"server":[...]}, and in GitHub Actions writes `local` and
// `server` to $GITHUB_OUTPUT. --package limits it to one Action package: if that
// package has no smoke test, it lists nothing and warns. --major names the major
// that was released: smoke tests only cover each package's current major, so for
// an older major, such as a backport, it lists nothing and warns.

import { appendFileSync, existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { listPackages } from './affected-packages.mjs';

export const WORKFLOW_TEST = 'workflow-test/action.yml';
export const SMOKE_TEST = 'smoke-test/action.yml';
export const WORKFLOW_TEST_DISPATCHER = '.github/actions/workflow-test/action.yml';
export const SMOKE_TEST_DISPATCHER = '.github/actions/smoke-test/action.yml';

const MARKER = 'x-release-please-major';

/**
 * @typedef {object} TestedPackage
 * @property {string} name
 * @property {number} major The major in its package.json.
 * @property {boolean} server Whether its tests need an Octopus Server.
 */

/**
 * Rewrites a workflow test into its smoke test.
 *
 * @param {string} name The package.
 * @param {number} major The package's current major.
 * @param {string} source The package's workflow-test/action.yml.
 * @returns {string} The package's smoke-test/action.yml.
 */
export function smokeTest(name, major, source) {
  assertPackageName(name);
  const where = `packages/${name}/${WORKFLOW_TEST}`;

  // `- uses: ./packages/<name>` or `uses: './packages/<name>/'`, and nothing after it.
  const rewritable = new RegExp(`^(\\s*(?:-\\s+)?uses:\\s*)(['"]?)\\./packages/${name}/?\\2\\s*$`);
  // Any other reference to the package itself, such as one with a comment after it.
  const local = new RegExp(`uses:\\s*['"]?\\./packages/${name}/?(?=['"\\s#]|$)`);
  // GitHub ignores case in owner and repository names.
  const published = new RegExp(`uses:\\s*['"]?OctopusDeploy/${name}@`, 'i');

  let rewritten = 0;
  const lines = source.split('\n').map((line, index) => {
    const at = `${where}:${index + 1}`;
    if (line.includes(MARKER)) {
      throw new Error(`${at} has # ${MARKER}. Only the generated smoke test has it.`);
    }
    if (published.test(line)) {
      throw new Error(`${at} uses the published OctopusDeploy/${name}. A workflow test uses ./packages/${name}.`);
    }
    const match = rewritable.exec(line);
    if (match) {
      rewritten += 1;
      return `${match[1]}OctopusDeploy/${name}@v${major} # ${MARKER}`;
    }
    if (local.test(line)) {
      throw new Error(`${at} can't be rewritten. Put \`uses: ./packages/${name}\` on its own, with nothing after it.`);
    }
    return line;
  });

  if (rewritten === 0) {
    throw new Error(`${where} never runs \`uses: ./packages/${name}\`, so its smoke test would test nothing.`);
  }

  return [
    `# Generated from ${WORKFLOW_TEST} by scripts/generate-smoke-tests.mjs. Don't edit it:`,
    '# change the workflow test and run npm run smoke-tests:generate. Release Please',
    '# updates the major in the release PR.',
    ...lines,
  ].join('\n');
}

/**
 * The composite action that runs one package's workflow test or smoke test.
 *
 * @param {'workflow-test' | 'smoke-test'} kind
 * @param {string[]} names The packages that have one.
 * @returns {string}
 */
export function dispatcher(kind, names) {
  names.forEach(assertPackageName);
  const what = kind === 'workflow-test' ? 'workflow test' : 'smoke test';
  const caller = kind === 'workflow-test' ? 'test.yml' : 'smoke-test.yml';
  const known = names.length === 0 ? [] : [`          ${names.join(' | ')}) ;;`];
  // A missing workflow test is allowed. A missing smoke test means this
  // dispatcher is out of date, because smoke-test.yml only lists packages with one.
  const unknown =
    kind === 'workflow-test'
      ? [
          `            echo "::notice::$PACKAGE has no ${what}, so it's skipped. Add packages/$PACKAGE/${WORKFLOW_TEST} and run npm run smoke-tests:generate."`,
        ]
      : [
          `            echo "::error::$PACKAGE has no ${what}. Add packages/$PACKAGE/${WORKFLOW_TEST} and run npm run smoke-tests:generate."`,
          '            exit 1',
        ];

  return [
    "# Generated by scripts/generate-smoke-tests.mjs. Don't edit it: run",
    '# npm run smoke-tests:generate.',
    '#',
    `# Runs one package's ${what}. ${caller} names the package from a matrix, and`,
    "# `uses:` can't be an expression, so this has a step for each package.",
    '',
    `name: Run a ${what}`,
    `description: Runs packages/<package>/${kind}/action.yml`,
    'inputs:',
    '  package:',
    '    description: The package, such as await-task-action',
    '    required: true',
    '  fixtures:',
    "    description: The package's fixtures from setup-fixtures, as JSON",
    '    required: false',
    "    default: '{}'",
    'runs:',
    '  using: composite',
    '  steps:',
    `    - name: Check the package has a ${what}`,
    '      shell: bash',
    '      env:',
    '        PACKAGE: ${{ inputs.package }}',
    '      run: |',
    '        case "$PACKAGE" in',
    ...known,
    '          *)',
    ...unknown,
    '            ;;',
    '        esac',
    ...names.flatMap((name) => [
      '',
      `    - name: Run the ${what} for ${name}`,
      `      if: inputs.package == '${name}'`,
      `      uses: ./packages/${name}/${kind}`,
      '      with:',
      '        fixtures: ${{ inputs.fixtures }}',
    ]),
    '',
  ].join('\n');
}

/**
 * @param {string} root The repository root.
 * @returns {TestedPackage[]} The Action packages that have a workflow test.
 */
export function testedPackages(root) {
  return listPackages(root)
    .filter((pkg) => pkg.isAction && existsSync(join(root, 'packages', pkg.name, WORKFLOW_TEST)))
    .map((pkg) => ({ name: pkg.name, major: majorOf(root, pkg.name), server: pkg.server }));
}

/**
 * @param {string} root
 * @returns {{ files: Map<string, string>, stale: string[] }} The generated files by path, and generated files that no longer have a source.
 */
export function generate(root) {
  const tested = testedPackages(root);
  /** @type {Map<string, string>} */
  const files = new Map();
  for (const pkg of tested) {
    const source = readFileSync(join(root, 'packages', pkg.name, WORKFLOW_TEST), 'utf8');
    files.set(`packages/${pkg.name}/${SMOKE_TEST}`, smokeTest(pkg.name, pkg.major, source));
  }
  const names = tested.map((pkg) => pkg.name);
  files.set(WORKFLOW_TEST_DISPATCHER, dispatcher('workflow-test', names));
  files.set(SMOKE_TEST_DISPATCHER, dispatcher('smoke-test', names));

  const stale = globSync(`packages/*/${SMOKE_TEST}`, { cwd: root })
    .map((path) => path.split('\\').join('/'))
    .filter((path) => !files.has(path))
    .sort();
  return { files, stale };
}

/**
 * @param {string} root
 * @param {{ package?: string, major?: number }} filter
 * @returns {{ local: string[], server: string[] }}
 */
export function listSmokeTests(root, filter = {}) {
  let tested = testedPackages(root);

  if (filter.package !== undefined) {
    const pkg = tested.find((candidate) => candidate.name === filter.package);
    if (!pkg) {
      // A typo in a manual run fails. An Action without a workflow test only warns,
      // like test.yml, so its distribution doesn't fail for a missing test level.
      if (!listPackages(root).some((candidate) => candidate.isAction && candidate.name === filter.package)) {
        throw new Error(`${filter.package} isn't an Action package.`);
      }
      console.error(
        `::warning::${filter.package} has no smoke test, so nothing tests it. Add packages/${filter.package}/${WORKFLOW_TEST} and run npm run smoke-tests:generate.`,
      );
      return { local: [], server: [] };
    }
    tested = [pkg];
    if (filter.major !== undefined && filter.major !== pkg.major) {
      console.error(
        `::warning::Smoke tests only cover ${pkg.name}'s current major, v${pkg.major}, so nothing tests v${filter.major}.`,
      );
      tested = [];
    }
  } else if (filter.major !== undefined) {
    throw new Error('--major needs --package.');
  }

  return {
    local: tested.filter((pkg) => !pkg.server).map((pkg) => pkg.name),
    server: tested.filter((pkg) => pkg.server).map((pkg) => pkg.name),
  };
}

/**
 * @param {string} root
 * @param {string} name
 */
function majorOf(root, name) {
  /** @type {{ version?: unknown }} */
  const manifest = JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8'));
  const match = typeof manifest.version === 'string' ? /^(0|[1-9]\d*)\.\d+\.\d+$/.exec(manifest.version) : null;
  if (!match) throw new Error(`packages/${name}/package.json has no X.Y.Z version.`);
  return Number(match[1]);
}

/** @param {string} name */
function assertPackageName(name) {
  // It goes into patterns and generated YAML, so only the characters a package name has.
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`${name} isn't a package name.`);
}

function main() {
  const { values } = parseArgs({
    options: {
      check: { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
      package: { type: 'string' },
      major: { type: 'string' },
    },
  });
  const root = join(import.meta.dirname, '..');

  if (values.list) {
    const major = values.major === undefined || values.major === '' ? undefined : Number(values.major);
    if (major !== undefined && !Number.isInteger(major)) throw new Error(`${values.major} isn't a major version.`);
    const pkg = values.package === '' ? undefined : values.package;
    const listed = listSmokeTests(root, { package: pkg, major });
    console.log(JSON.stringify(listed));
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `local=${JSON.stringify(listed.local)}\nserver=${JSON.stringify(listed.server)}\n`,
      );
    }
    return;
  }
  if (values.package !== undefined || values.major !== undefined) {
    throw new Error('--package and --major only go with --list.');
  }

  const { files, stale } = generate(root);

  if (values.check) {
    const outOfDate = [...files]
      .filter(([path, content]) => {
        const file = join(root, path);
        return !existsSync(file) || readFileSync(file, 'utf8') !== content;
      })
      .map(([path]) => path);
    for (const path of outOfDate) console.error(`Out of date: ${path}`);
    for (const path of stale) console.error(`No workflow test generates it: ${path}`);
    if (outOfDate.length > 0 || stale.length > 0) {
      console.error(
        '::error::The generated smoke tests are out of date. Run npm run smoke-tests:generate and commit the result.',
      );
      process.exit(1);
    }
    console.log('The generated smoke tests are up to date.');
    return;
  }

  for (const [path, content] of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  for (const path of stale) rmSync(join(root, dirname(path)), { recursive: true, force: true });
  console.log(`Wrote ${files.size} files${stale.length > 0 ? `, deleted ${stale.join(', ')}` : ''}.`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
