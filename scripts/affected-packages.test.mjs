import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { affectedPackages, listPackages } from './affected-packages.mjs';

/** @type {import('./affected-packages.mjs').Package[]} */
const packages = [
  { name: 'await-task-action', isAction: true, server: true },
  { name: 'create-zip-package-action', isAction: true, server: false },
  { name: 'login', isAction: true, server: true },
  { name: 'test-fixtures', isAction: false, server: false },
];
const everyAction = {
  local: ['create-zip-package-action'],
  server: ['await-task-action', 'login'],
};

describe('affectedPackages', () => {
  it('affects nothing when nothing changed', () => {
    assert.deepEqual(affectedPackages(packages, []), { local: [], server: [] });
  });

  it('affects only the Actions whose files changed', () => {
    const changed = ['packages/await-task-action/src/index.ts', 'packages/create-zip-package-action/README.md'];
    assert.deepEqual(affectedPackages(packages, changed), {
      local: ['create-zip-package-action'],
      server: ['await-task-action'],
    });
  });

  it('affects every Action when a file outside packages/ changed', () => {
    for (const file of ['package-lock.json', '.github/workflows/test.yml', 'scripts/generate-smoke-tests.mjs']) {
      assert.deepEqual(affectedPackages(packages, [file]), everyAction, file);
    }
  });

  it('affects every Action when a shared package changed', () => {
    assert.deepEqual(affectedPackages(packages, ['packages/test-fixtures/src/index.ts']), everyAction);
  });

  it('affects every Action when a package that no longer exists changed', () => {
    assert.deepEqual(affectedPackages(packages, ['packages/removed-action/action.yml']), everyAction);
  });

  it('ignores the Release Please manifest', () => {
    const changed = ['.release-please-manifest.json', 'packages/login/CHANGELOG.md', 'packages/login/package.json'];
    assert.deepEqual(affectedPackages(packages, changed), { local: [], server: ['login'] });
  });

  it('affects every Action when asked for all', () => {
    assert.deepEqual(affectedPackages(packages, 'all'), everyAction);
  });

  it('affects nothing when there are no packages', () => {
    assert.deepEqual(affectedPackages([], 'all'), { local: [], server: [] });
    assert.deepEqual(affectedPackages([], ['package.json']), { local: [], server: [] });
  });
});

describe('listPackages', () => {
  const root = mkdtempSync(join(tmpdir(), 'affected-packages-'));
  after(() => rmSync(root, { recursive: true, force: true }));

  /**
   * @param {string} name
   * @param {object} manifest
   * @param {boolean} isAction
   */
  const addPackage = (name, manifest, isAction) => {
    const dir = join(root, 'packages', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
    if (isAction) writeFileSync(join(dir, 'action.yml'), '');
  };

  it('returns nothing when there is no packages directory', () => {
    assert.deepEqual(listPackages(root), []);
  });

  it('reads each package, sorted by name', () => {
    addPackage('login', { octopusTest: { server: true } }, true);
    addPackage('create-zip-package-action', {}, true);
    addPackage('test-fixtures', { private: true }, false);
    addPackage('not-a-flag', { octopusTest: { server: 'yes' } }, true);
    mkdirSync(join(root, 'packages', 'not-a-package'));

    assert.deepEqual(listPackages(root), [
      { name: 'create-zip-package-action', isAction: true, server: false },
      { name: 'login', isAction: true, server: true },
      { name: 'not-a-flag', isAction: true, server: false },
      { name: 'test-fixtures', isAction: false, server: false },
    ]);
  });
});
