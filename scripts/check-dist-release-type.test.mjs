import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { distFiles, isReleasingTitle } from './check-dist-release-type.mjs';

const script = join(import.meta.dirname, 'check-dist-release-type.mjs');

/**
 * @param {string} title
 * @param {string[]} files
 */
function run(title, files) {
  return spawnSync(process.execPath, [script, '--title', title], { input: files.join('\n'), encoding: 'utf8' });
}

describe('isReleasingTitle', () => {
  it('releases feat, fix, perf and revert', () => {
    for (const title of ['feat: add an input', 'fix: retry', 'perf: cache it', 'revert: undo it']) {
      assert.equal(isReleasingTitle(title), true, title);
    }
  });

  it('releases a scoped type', () => {
    assert.equal(isReleasingTitle('fix(deps): update esbuild to 0.29.0'), true);
  });

  it('releases any breaking change', () => {
    for (const title of ['chore!: drop Node.js 20', 'refactor(api)!: rename an input']) {
      assert.equal(isReleasingTitle(title), true, title);
    }
  });

  it('does not release other types', () => {
    for (const title of [
      'chore: tidy',
      'chore(deps): update eslint',
      'deps: update eslint',
      'ci: cache npm',
      'docs: fix a typo',
      'test: add a case',
    ]) {
      assert.equal(isReleasingTitle(title), false, title);
    }
  });

  it('does not release a title that is not a Conventional Commit', () => {
    for (const title of ['Fix the build', 'Fix: the build', 'fix the build']) {
      assert.equal(isReleasingTitle(title), false, title);
    }
  });
});

describe('distFiles', () => {
  it('keeps only files in a package dist/', () => {
    const files = [
      'packages/login/dist/index.js',
      'packages/login/src/index.ts',
      'packages/login/distribution.md',
      'dist/index.js',
      'scripts/distribute-release.mjs',
    ];
    assert.deepEqual(distFiles(files), ['packages/login/dist/index.js']);
  });
});

describe('check-dist-release-type.mjs', () => {
  it('passes with no dist/ changes, whatever the title', () => {
    const result = run('chore: tidy', ['packages/login/src/index.ts']);
    assert.equal(result.status, 0, result.stdout);
  });

  it('passes a dist/ change with a releasing title', () => {
    const result = run('fix(deps): update esbuild', ['packages/login/dist/index.js']);
    assert.equal(result.status, 0, result.stdout);
  });

  it('fails a dist/ change with a non-releasing title, naming the packages', () => {
    const result = run('chore(deps): update esbuild', [
      'packages/login/dist/index.js',
      'packages/await-task-action/dist/index.js',
      'packages/login/dist/licenses.txt',
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /::error /);
    assert.match(result.stdout, /`login`, `await-task-action`/);
  });

  it('needs a title', () => {
    const result = spawnSync(process.execPath, [script], { input: '', encoding: 'utf8' });
    assert.equal(result.status, 2);
  });
});
