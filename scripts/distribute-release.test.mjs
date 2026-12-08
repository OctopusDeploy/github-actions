import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseReleaseTag, planTags } from './distribute-release.mjs';

describe('parseReleaseTag', () => {
  it('splits a release tag into package, version and major', () => {
    assert.deepEqual(parseReleaseTag('await-task-action-v4.1.0'), {
      package: 'await-task-action',
      version: '4.1.0',
      major: 4,
    });
  });

  it('rejects anything else', () => {
    for (const tag of [
      'v4.1.0',
      'await-task-action-4.1.0',
      'login-v2.0',
      'login-v2.0.0-beta.1',
      'Login-v2.0.0',
      'x-v01.0.0',
    ]) {
      assert.throws(() => parseReleaseTag(tag), /isn't a release tag/, tag);
    }
  });
});

describe('distribute-release.mjs parse', () => {
  const lib = join(import.meta.dirname, 'distribute-release.mjs');
  /** @type {string} */
  let source;

  before(() => {
    source = mkdtempSync(join(tmpdir(), 'distribute-release-parse-'));
    mkdirSync(join(source, 'packages', 'demo'), { recursive: true });
    writeFileSync(join(source, 'release-please-config.json'), '{ "packages": { "packages/demo": {} } }\n');
    writeFileSync(join(source, 'packages', 'demo', 'action.yml'), 'runs:\n  using: node24\n');
    writeFileSync(join(source, 'packages', 'demo', 'package.json'), '{ "version": "4.1.0" }\n');
  });

  after(() => rmSync(source, { recursive: true, force: true }));

  /**
   * @param {string} tag
   * @param {string} [dir]
   */
  const parse = (tag, dir = source) =>
    spawnSync(process.execPath, [lib, 'parse', tag, dir], {
      env: { ...process.env, GITHUB_OUTPUT: '' },
      encoding: 'utf8',
    });

  it('reads the package from the release checkout it is given', () => {
    const result = parse('demo-v4.1.0');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'package=demo\nversion=4.1.0\nmajor=4\n');
  });

  it("rejects a version that doesn't match package.json", () => {
    const result = parse('demo-v4.1.1');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /has version 4\.1\.0/);
  });

  it("rejects a package that isn't in release-please-config.json", () => {
    const result = parse('other-v1.0.0');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /isn't in release-please-config\.json/);
  });

  it('rejects a tag imported from an old repository', () => {
    const imported = mkdtempSync(join(tmpdir(), 'distribute-release-imported-'));
    try {
      const result = parse('demo-v4.0.8', imported);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /isn't a monorepo release/);
    } finally {
      rmSync(imported, { recursive: true, force: true });
    }
  });
});

describe('planTags', () => {
  const tags = ['v3', 'v3.2', 'v3.2.0', 'v4', 'v4.0', 'v4.0.7', 'v4.0.8', 'v4.1', 'v4.1.0', 'not-a-version'];

  it('moves both floating tags for a new latest release', () => {
    assert.deepEqual(planTags('4.1.1', tags), { latest: true, moveMinor: true, moveMajor: true, previous: 'v4.1.0' });
    assert.deepEqual(planTags('4.2.0', tags), { latest: true, moveMinor: true, moveMajor: true, previous: 'v4.1.0' });
    assert.deepEqual(planTags('5.0.0', tags), { latest: true, moveMinor: true, moveMajor: true, previous: 'v4.1.0' });
  });

  it("moves only vX.Y for a backport to an older minor, and isn't latest", () => {
    assert.deepEqual(planTags('4.0.9', tags), { latest: false, moveMinor: true, moveMajor: false, previous: 'v4.0.8' });
  });

  it("moves vX.Y and vX for a backport to an older major, and leaves the newer major's tags", () => {
    assert.deepEqual(planTags('3.2.1', tags), { latest: false, moveMinor: true, moveMajor: true, previous: 'v3.2.0' });
  });

  it('moves nothing for a release below the highest in its minor', () => {
    assert.deepEqual(planTags('4.0.6', tags), {
      latest: false,
      moveMinor: false,
      moveMajor: false,
      previous: 'v3.2.0',
    });
  });

  it('gives the same answer when run again after the release is tagged', () => {
    assert.deepEqual(
      planTags('4.1.0', tags),
      planTags(
        '4.1.0',
        tags.filter((tag) => tag !== 'v4.1.0'),
      ),
    );
    assert.deepEqual(planTags('4.1.0', tags), { latest: true, moveMinor: true, moveMajor: true, previous: 'v4.0.8' });
  });

  it('handles a repository with no releases', () => {
    assert.deepEqual(planTags('1.0.0', []), { latest: true, moveMinor: true, moveMajor: true, previous: null });
  });

  it('compares versions as numbers, not text', () => {
    assert.deepEqual(planTags('4.10.0', ['v4.9.0', 'v4.9']), {
      latest: true,
      moveMinor: true,
      moveMajor: true,
      previous: 'v4.9.0',
    });
  });
});

describe('distribute-release.sh', () => {
  const script = join(import.meta.dirname, 'distribute-release.sh');
  /** @type {string} */
  let dir;
  /** @type {string} */
  let remote;
  let runs = 0;

  // Leave the developer's own git config out of it, such as commit signing.
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  /**
   * @param {string} cwd
   * @param {string[]} args
   */
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  /**
   * @param {string} ref
   * @param {string} [repo]
   */
  const remoteRef = (ref, repo = remote) => git(repo, 'rev-parse', `${ref}^{commit}`);
  const remoteRefs = (repo = remote) => git(repo, 'show-ref');

  /**
   * Creates an old repository: its source, with releases tagged as the old workflows did.
   * @param {string} name
   * @param {{ workflows?: boolean, removeWorkflows?: boolean }} [options] whether its
   *   releases have .github/workflows/, and whether a later commit on main removes it
   */
  function oldRepository(name, { workflows = false, removeWorkflows = false } = {}) {
    const repo = join(dir, `${name}.git`);
    git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', repo);
    const seed = join(dir, `${name}-seed`);
    git(dir, 'clone', '--quiet', repo, seed);
    mkdirSync(join(seed, 'src'));
    if (workflows) mkdirSync(join(seed, '.github', 'workflows'), { recursive: true });
    for (const [version, tags] of /** @type {const} */ ([
      ['3.2.0', ['v3.2', 'v3']],
      ['4.0.8', ['v4.0', 'v4']],
    ])) {
      writeFileSync(join(seed, 'src', 'index.ts'), `// ${version}\n`);
      writeFileSync(join(seed, 'package.json'), `{ "version": "${version}" }\n`);
      if (workflows) writeFileSync(join(seed, '.github', 'workflows', 'test.yml'), `# ${version}\n`);
      git(seed, 'add', '-A');
      git(seed, 'commit', '--quiet', '-m', `chore: release ${version}`);
      git(seed, 'tag', `v${version}`);
      for (const tag of tags) git(seed, 'tag', '-f', '-a', tag, '-m', tag);
    }
    if (removeWorkflows) {
      rmSync(join(seed, '.github'), { recursive: true });
      git(seed, 'add', '-A');
      git(seed, 'commit', '--quiet', '-m', 'ci: remove the workflows');
    }
    git(seed, 'push', '--quiet', 'origin', 'main', '--tags');
    return repo;
  }

  /**
   * Writes the monorepo at a release, with demo's files.
   * @param {string} version
   * @param {{ changelog?: boolean }} [options]
   */
  function source(version, { changelog = true } = {}) {
    const root = join(dir, `source-${version}-${(runs += 1)}`);
    const pkg = join(root, 'packages', 'demo');
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    mkdirSync(join(pkg, 'src'), { recursive: true });
    writeFileSync(join(root, 'LICENSE'), 'Apache License\n');
    writeFileSync(join(pkg, 'action.yml'), "runs:\n  using: node24\n  main: 'dist/index.js'\n");
    writeFileSync(
      join(pkg, 'README.md'),
      '# demo\n\n- uses: OctopusDeploy/demo@v4 # x-release-please-major\n- uses: OctopusDeploy/login@v2\n',
    );
    if (changelog) writeFileSync(join(pkg, 'CHANGELOG.md'), `# Changelog\n\n## ${version}\n`);
    writeFileSync(join(pkg, 'dist', 'index.js'), `console.log('${version}');\n`);
    writeFileSync(join(pkg, 'src', 'index.ts'), 'not published\n');
    writeFileSync(join(pkg, 'package.json'), `{ "version": "${version}" }\n`);
    return root;
  }

  /**
   * Clones the distribution repository and runs the script for one release.
   * @param {string} version
   * @param {string} sourceDir
   * @param {string} [repo]
   */
  function distribute(version, sourceDir, repo = remote) {
    const clone = join(dir, `distribution-${(runs += 1)}`);
    git(dir, 'clone', '--quiet', repo, clone);
    const output = join(dir, `output-${runs}`);
    writeFileSync(output, '');
    const result = spawnSync('bash', [script, sourceDir, clone, 'demo', version], {
      env: { ...env, GITHUB_OUTPUT: output },
      encoding: 'utf8',
    });
    return { ...result, outputs: readFileSync(output, 'utf8') };
  }

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'distribute-release-'));
    remote = oldRepository('remote');
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  it('publishes the latest release on the default branch and moves both floating tags', () => {
    const oldMain = remoteRef('main');
    const v3 = remoteRef('v3');
    const v40 = remoteRef('v4.0');

    const result = distribute('4.1.0', source('4.1.0'));
    assert.equal(result.status, 0, result.stderr);

    const main = remoteRef('main');
    assert.equal(git(remote, 'log', '-1', '--format=%s', main), 'Release v4.1.0');
    assert.equal(git(remote, 'rev-parse', `${main}^`), oldMain);
    assert.deepEqual(git(remote, 'ls-tree', '-r', '--name-only', main).split('\n'), [
      'CHANGELOG.md',
      'LICENSE',
      'README.md',
      'action.yml',
      'dist/index.js',
    ]);
    assert.equal(
      git(remote, 'show', `${main}:README.md`),
      '# demo\n\n- uses: OctopusDeploy/demo@v4\n- uses: OctopusDeploy/login@v2',
    );
    for (const tag of ['v4.1.0', 'v4.1', 'v4']) assert.equal(remoteRef(tag), main, tag);
    assert.equal(remoteRef('v4.0'), v40);
    assert.equal(remoteRef('v3'), v3);
    assert.match(result.outputs, /^latest=true$/m);
    assert.match(result.outputs, new RegExp(`^commit=${main}$`, 'm'));
  });

  it('changes nothing when run again for the same release', () => {
    const before = remoteRefs();
    const result = distribute('4.1.0', source('4.1.0'));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Nothing to push/);
    assert.equal(remoteRefs(), before);
  });

  it('publishes a backport after the release it follows, off the default branch', () => {
    const main = remoteRef('main');
    const v4 = remoteRef('v4');
    const v408 = remoteRef('v4.0.8');

    const result = distribute('4.0.9', source('4.0.9'));
    assert.equal(result.status, 0, result.stderr);

    const backport = remoteRef('v4.0.9');
    assert.equal(git(remote, 'rev-parse', `${backport}^`), v408);
    assert.equal(git(remote, 'show', `${backport}:dist/index.js`), "console.log('4.0.9');");
    assert.equal(remoteRef('v4.0'), backport);
    assert.equal(remoteRef('v4'), v4);
    assert.equal(remoteRef('main'), main);
    assert.match(result.outputs, /^latest=false$/m);
  });

  it("moves an older major's tags for its backport, and leaves the newer major's", () => {
    const v4 = remoteRef('v4');
    const result = distribute('3.2.1', source('3.2.1'));
    assert.equal(result.status, 0, result.stderr);
    const backport = remoteRef('v3.2.1');
    assert.equal(remoteRef('v3.2'), backport);
    assert.equal(remoteRef('v3'), backport);
    assert.equal(remoteRef('v4'), v4);
  });

  it('refuses to replace a release that exists with other files', () => {
    const before = remoteRefs();
    const changed = source('4.1.0');
    writeFileSync(join(changed, 'packages', 'demo', 'dist', 'index.js'), "console.log('changed');\n");
    const result = distribute('4.1.0', changed);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /already exists in the distribution repository with different files/);
    assert.equal(remoteRefs(), before);
  });

  it('pushes nothing if a release file is missing', () => {
    const before = remoteRefs();
    const result = distribute('4.1.1', source('4.1.1', { changelog: false }));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /CHANGELOG\.md doesn't exist/);
    assert.equal(remoteRefs(), before);
  });

  // The App can't change workflow files, so no commit it pushes may delete them.
  describe('with the old .github/workflows/', () => {
    /** @type {string} */
    let removed;
    /** @type {string} */
    let kept;

    before(() => {
      removed = oldRepository('workflows-removed', { workflows: true, removeWorkflows: true });
      kept = oldRepository('workflows-kept', { workflows: true });
    });

    it('publishes the first release once a PR has removed them from the default branch', () => {
      const oldMain = remoteRef('main', removed);
      const result = distribute('4.1.0', source('4.1.0'), removed);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(git(removed, 'rev-parse', 'main^'), oldMain);
    });

    it('refuses a backport onto a release from before the monorepo, which still has them', () => {
      const before = remoteRefs(removed);
      const result = distribute('4.0.9', source('4.0.9'), removed);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /v4\.0\.9 is a backport onto v4\.0\.8, which is from before the monorepo/);
      assert.equal(remoteRefs(removed), before);
    });

    it('publishes a backport onto a release from the monorepo', () => {
      const v410 = remoteRef('v4.1.0', removed);
      assert.equal(distribute('4.2.0', source('4.2.0'), removed).status, 0);

      const result = distribute('4.1.1', source('4.1.1'), removed);
      assert.equal(result.status, 0, result.stderr);
      const backport = remoteRef('v4.1.1', removed);
      assert.equal(git(removed, 'rev-parse', `${backport}^`), v410);
      assert.equal(remoteRef('v4.1', removed), backport);
      assert.notEqual(remoteRef('main', removed), backport);
    });

    it('pushes nothing while the default branch still has them', () => {
      const before = remoteRefs(kept);
      const result = distribute('4.1.0', source('4.1.0'), kept);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /main still has \.github\/workflows\//);
      assert.equal(remoteRefs(kept), before);
    });
  });
});
