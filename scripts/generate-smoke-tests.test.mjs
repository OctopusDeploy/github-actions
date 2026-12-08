import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  dispatcher,
  generate,
  listSmokeTests,
  SMOKE_TEST_DISPATCHER,
  smokeTest,
  WORKFLOW_TEST_DISPATCHER,
} from './generate-smoke-tests.mjs';

const script = join(import.meta.dirname, 'generate-smoke-tests.mjs');
const repoRoot = join(import.meta.dirname, '..');

const workflowTest = `name: Workflow test
description: Runs await-task-action against the fixtures
inputs:
  fixtures:
    description: The fixtures from setup-fixtures, as JSON
    required: true
runs:
  using: composite
  steps:
    - uses: ./packages/install-octopus-cli-action
    - name: Await the task
      id: await
      uses: ./packages/await-task-action
      with:
        server_task_id: \${{ fromJSON(inputs.fixtures).server_task_id }}
    - uses: './packages/await-task-action/'
`;

describe('smokeTest', () => {
  it("rewrites the package's own uses: lines to the published major, and leaves other packages local", () => {
    const lines = smokeTest('await-task-action', 4, workflowTest).split('\n');
    assert.match(lines[0], /^# Generated from workflow-test\/action\.yml/);
    assert.ok(lines.includes('      uses: OctopusDeploy/await-task-action@v4 # x-release-please-major'));
    assert.ok(lines.includes('    - uses: OctopusDeploy/await-task-action@v4 # x-release-please-major'));
    assert.ok(lines.includes('    - uses: ./packages/install-octopus-cli-action'));
    assert.ok(!lines.some((line) => line.includes('./packages/await-task-action')));
  });

  it('changes nothing else', () => {
    const generated = smokeTest('await-task-action', 4, workflowTest).split('\n').slice(3);
    const source = workflowTest.split('\n');
    assert.equal(generated.length, source.length);
    const changed = source.filter((line, index) => line !== generated[index]);
    assert.equal(changed.length, 2);
  });

  it("doesn't touch a package whose name only starts with this one", () => {
    const source = '    - uses: ./packages/login\n    - uses: ./packages/login-extra\n';
    const generated = smokeTest('login', 2, source);
    assert.match(generated, /uses: OctopusDeploy\/login@v2 # x-release-please-major/);
    assert.match(generated, /uses: \.\/packages\/login-extra$/m);
  });

  it("fails if the workflow test never uses the package, so it can't pass by testing nothing", () => {
    assert.throws(() => smokeTest('login', 2, '    - uses: ./packages/install-octopus-cli-action\n'), /never runs/);
  });

  it("fails on a line it can't rewrite", () => {
    assert.throws(() => smokeTest('login', 2, '    - uses: ./packages/login # a comment\n'), /:1 can't be rewritten/);
  });

  it('fails if the workflow test already uses the published Action', () => {
    assert.throws(
      () => smokeTest('login', 2, '    - uses: ./packages/login\n    - uses: octopusdeploy/login@v2\n'),
      /:2 uses the published/,
    );
  });

  it('fails if the workflow test has the Release Please marker', () => {
    assert.throws(() => smokeTest('login', 2, '    - uses: ./packages/login\n# x-release-please-major\n'), /:2 has/);
  });
});

describe('dispatcher', () => {
  it('has a step for each package, guarded by its name', () => {
    const generated = dispatcher('smoke-test', ['await-task-action', 'login']);
    assert.match(
      generated,
      /if: inputs\.package == 'await-task-action'\n\s+uses: \.\/packages\/await-task-action\/smoke-test\n/,
    );
    assert.match(generated, /if: inputs\.package == 'login'\n\s+uses: \.\/packages\/login\/smoke-test\n/);
    assert.match(generated, /await-task-action \| login\) ;;/);
  });

  it('skips a package without a workflow test, which is a missing test level', () => {
    const generated = dispatcher('workflow-test', []);
    assert.doesNotMatch(generated, /^\s+uses:/m);
    assert.doesNotMatch(generated, /\) ;;/);
    assert.match(generated, /::notice::\$PACKAGE has no workflow test, so it's skipped/);
    assert.doesNotMatch(generated, /exit 1/);
  });

  it("fails for a package without a smoke test, which smoke-test.yml shouldn't have listed", () => {
    const generated = dispatcher('smoke-test', []);
    assert.match(generated, /::error::\$PACKAGE has no smoke test/);
    assert.match(generated, /exit 1/);
  });

  it('refuses a name that would break the YAML', () => {
    assert.throws(() => dispatcher('smoke-test', ["x'"]), /isn't a package name/);
  });
});

describe('the repository', () => {
  it('has up-to-date generated files', () => {
    const result = spawnSync(process.execPath, [script, '--check'], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  });
});

describe('with packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'generate-smoke-tests-'));
  after(() => rmSync(root, { recursive: true, force: true }));

  /** @param {string} path @param {string} content */
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  /** @param {string} name @param {string} version @param {object} [extra] */
  const writePackage = (name, version, extra = {}) => {
    write(`packages/${name}/package.json`, JSON.stringify({ name, version, ...extra }));
    write(`packages/${name}/action.yml`, 'name: x\n');
  };

  writePackage('await-task-action', '4.1.0', { octopusTest: { server: true } });
  write('packages/await-task-action/workflow-test/action.yml', workflowTest);
  writePackage('create-zip-package-action', '5.0.0');
  write(
    'packages/create-zip-package-action/workflow-test/action.yml',
    '    - uses: ./packages/create-zip-package-action\n',
  );
  writePackage('login', '2.0.3');
  write('packages/test-fixtures/package.json', JSON.stringify({ name: 'test-fixtures', private: true }));
  write('packages/login/smoke-test/action.yml', 'left over\n');

  it('generates a smoke test for each package with a workflow test, and the dispatchers', () => {
    const { files, stale } = generate(root);
    assert.deepEqual(
      [...files.keys()].sort(),
      [
        SMOKE_TEST_DISPATCHER,
        WORKFLOW_TEST_DISPATCHER,
        'packages/await-task-action/smoke-test/action.yml',
        'packages/create-zip-package-action/smoke-test/action.yml',
      ].sort(),
    );
    assert.match(files.get('packages/create-zip-package-action/smoke-test/action.yml') ?? '', /@v5 #/);
    assert.deepEqual(stale, ['packages/login/smoke-test/action.yml']);
  });

  it('lists the packages with smoke tests, split by whether they need a server', () => {
    assert.deepEqual(listSmokeTests(root), { local: ['create-zip-package-action'], server: ['await-task-action'] });
    assert.deepEqual(listSmokeTests(root, { package: 'await-task-action', major: 4 }), {
      local: [],
      server: ['await-task-action'],
    });
  });

  it('lists nothing for an older major, such as a backport', () => {
    assert.deepEqual(listSmokeTests(root, { package: 'await-task-action', major: 3 }), { local: [], server: [] });
  });

  it('lists nothing for an Action without a smoke test, so its distribution still passes', () => {
    assert.deepEqual(listSmokeTests(root, { package: 'login' }), { local: [], server: [] });
    assert.deepEqual(listSmokeTests(root, { package: 'login', major: 2 }), { local: [], server: [] });
  });

  it("fails for a package that isn't an Action, such as a typo in a manual run", () => {
    assert.throws(() => listSmokeTests(root, { package: 'test-fixtures' }), /test-fixtures isn't an Action package/);
    assert.throws(() => listSmokeTests(root, { package: 'logn' }), /logn isn't an Action package/);
    assert.throws(() => listSmokeTests(root, { major: 4 }), /--major needs --package/);
  });

  it('round-trips: generating, then checking', () => {
    const { files, stale } = generate(root);
    for (const [path, content] of files) write(path, content);
    for (const path of stale) rmSync(join(root, path));
    assert.equal(readFileSync(join(root, SMOKE_TEST_DISPATCHER), 'utf8'), files.get(SMOKE_TEST_DISPATCHER));
    assert.deepEqual(generate(root).stale, []);
  });
});
