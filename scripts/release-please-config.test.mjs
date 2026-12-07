// Checks release-please-config.json and .release-please-manifest.json against
// the packages, so a package can't be left out of releases, or released when it
// shouldn't be, without a failing test. With no packages yet, only the
// repository-wide settings are checked.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { listPackages } from './affected-packages.mjs';

const root = join(import.meta.dirname, '..');

/**
 * @typedef {{ component?: string, 'extra-files'?: unknown[] } & Record<string, unknown>} PackageConfig
 * @typedef {{ packages: Record<string, PackageConfig> } & Record<string, unknown>} Config
 */

/** @type {Config} */
const config = JSON.parse(readFileSync(join(root, 'release-please-config.json'), 'utf8'));
/** @type {Record<string, string>} */
const manifest = JSON.parse(readFileSync(join(root, '.release-please-manifest.json'), 'utf8'));
const packages = listPackages(root);
const configured = Object.entries(config.packages);

describe('release-please-config.json', () => {
  it('opens a release PR for each package, and tags releases <package>-vX.Y.Z', () => {
    assert.equal(config['separate-pull-requests'], true);
    assert.equal(config['include-component-in-tag'], true);
    assert.equal(config['include-v-in-tag'], true);
    assert.equal(config['tag-separator'], '-');
    // A plugin such as node-workspace can merge the release PRs into one.
    assert.equal(config.plugins, undefined);
  });

  it('lists every Action package', () => {
    const missing = packages
      .filter((pkg) => pkg.isAction && !Object.hasOwn(config.packages, `packages/${pkg.name}`))
      .map((pkg) => pkg.name);
    assert.deepEqual(missing, [], 'Register these with Release Please, as convert-package.sh does');
  });

  for (const [path, settings] of configured) {
    describe(path, () => {
      const name = path.replace(/^packages\//, '');

      it('is an Action package, so a shared package is never released', () => {
        assert.match(path, /^packages\/[a-z0-9][a-z0-9-]*$/);
        assert.ok(existsSync(join(root, path, 'action.yml')), `${path} has no action.yml`);
      });

      it('is released under its directory name, which is its distribution repository', () => {
        assert.equal(settings.component, name);
      });

      it("updates the README's own uses: lines, and no others", () => {
        assert.ok(settings['extra-files']?.includes('README.md'), 'README.md is not in extra-files');
        // Checked again here, before the name goes into a pattern.
        assert.match(name, /^[a-z0-9][a-z0-9-]*$/);
        // GitHub ignores case in owner and repository names, so these lines work too.
        const own = new RegExp(`uses:\\s*['"]?OctopusDeploy/${name}@v\\d+(?![\\d.])`, 'i');
        // Release Please finds the annotation anywhere on the line, with or without a space after #.
        const marker = /x-release-please-major/;
        const lines = readFileSync(join(root, path, 'README.md'), 'utf8').split('\n');

        const unmarked = lines.filter((line) => own.test(line) && !marker.test(line));
        assert.deepEqual(unmarked, [], 'Each of these needs an inline # x-release-please-major comment');

        // Release Please replaces the first number on the line with the new major,
        // so anywhere else the annotation breaks the line: @v4.0.8 would become
        // @v5.0.8, and another Action's @v4 would become this one's major.
        const misplaced = lines.filter((line) => marker.test(line) && !own.test(line));
        assert.deepEqual(misplaced, [], `Only uses: OctopusDeploy/${name}@vN lines can have # x-release-please-major`);
      });

      it('has a version in the manifest', () => {
        assert.match(manifest[path] ?? '', /^\d+\.\d+\.\d+$/);
      });
    });
  }
});

describe('.release-please-manifest.json', () => {
  it('has a version only for the configured packages', () => {
    assert.deepEqual(Object.keys(manifest).sort(), Object.keys(config.packages).sort());
  });
});
