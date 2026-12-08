import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  authoredBy,
  checksVerdict,
  missingPackages,
  packageOfBranch,
  parseOptions,
  prVerdict,
  releaseRunsVerdict,
  selectReleasePrs,
} from './release-all.mjs';

/**
 * @param {number} number
 * @param {string} headRefName
 * @param {Partial<import('./release-all.mjs').ReleasePr>} [overrides]
 * @returns {import('./release-all.mjs').ReleasePr}
 */
function releasePr(number, headRefName, overrides = {}) {
  return {
    number,
    title: `chore(main): release ${headRefName}`,
    url: `https://github.com/OctopusDeploy/github-actions/pull/${number}`,
    headRefName,
    baseRefName: 'main',
    isDraft: false,
    author: { login: 'octopus-release-bot' },
    labels: [{ name: 'autorelease: pending' }],
    ...overrides,
  };
}

const branch = (/** @type {string} */ name) => `release-please--branches--main--components--${name}`;

/**
 * @param {string} name
 * @param {string | null} conclusion
 * @param {string} [startedAt]
 * @returns {import('./release-all.mjs').Check}
 */
function checkRun(name, conclusion, startedAt = '2026-12-08T00:00:00Z') {
  return {
    __typename: 'CheckRun',
    name,
    status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED',
    conclusion,
    startedAt,
  };
}

/**
 * @param {Partial<import('./release-all.mjs').PrState>} [overrides]
 * @returns {import('./release-all.mjs').PrState}
 */
function prState(overrides = {}) {
  return {
    number: 12,
    state: 'OPEN',
    headRefOid: 'a'.repeat(40),
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'BLOCKED',
    reviewDecision: 'REVIEW_REQUIRED',
    statusCheckRollup: [checkRun('all-checks-passed', 'SUCCESS'), checkRun('Static checks', 'SUCCESS')],
    ...overrides,
  };
}

/**
 * @param {string} headSha
 * @param {string} status
 * @param {string} [conclusion]
 * @returns {import('./release-all.mjs').WorkflowRun}
 */
function run(headSha, status, conclusion = '') {
  return { databaseId: 1, headSha, status, conclusion, url: `https://example.test/runs/${headSha}` };
}

describe('packageOfBranch', () => {
  it('reads the package from a release PR branch', () => {
    assert.equal(packageOfBranch(branch('await-task-action')), 'await-task-action');
  });

  it('returns undefined for any other branch', () => {
    assert.equal(packageOfBranch('release-please--branches--main'), undefined);
    assert.equal(packageOfBranch('lourens/bmbb-1594/add-release-please'), undefined);
  });
});

describe('selectReleasePrs', () => {
  const login = releasePr(3, branch('login'));
  const awaitTask = releasePr(5, branch('await-task-action'));
  const createRelease = releasePr(4, branch('create-release-action'));

  it('orders the release PRs by package', () => {
    assert.deepEqual(
      selectReleasePrs([login, awaitTask, createRelease]).map((pr) => pr.number),
      [5, 4, 3],
    );
  });

  it('ignores PRs without the label, on another base, or from another branch', () => {
    const prs = [
      awaitTask,
      releasePr(6, branch('login'), { labels: [{ name: 'autorelease: tagged' }] }),
      releasePr(7, branch('login'), { baseRefName: 'release/v1' }),
      releasePr(8, 'liamhughes/release-all-script'),
    ];
    assert.deepEqual(
      selectReleasePrs(prs).map((pr) => pr.number),
      [5],
    );
  });

  it('keeps only the named packages', () => {
    assert.deepEqual(
      selectReleasePrs([login, awaitTask, createRelease], ['login', 'await-task-action']).map((pr) => pr.number),
      [5, 3],
    );
  });

  it('selects nothing when there are no release PRs', () => {
    assert.deepEqual(selectReleasePrs([]), []);
  });
});

describe('missingPackages', () => {
  it('lists the named packages without a release PR', () => {
    const prs = [releasePr(3, branch('login'))];
    assert.deepEqual(missingPackages(prs, ['login', 'push-package-action']), ['push-package-action']);
    assert.deepEqual(missingPackages(prs, []), []);
  });
});

describe('authoredBy', () => {
  it('finds the PRs the user opened, ignoring case', () => {
    const prs = [releasePr(3, branch('login'), { author: { login: 'LiamHughes' } }), releasePr(4, branch('a'))];
    assert.deepEqual(
      authoredBy(prs, 'liamhughes').map((pr) => pr.number),
      [3],
    );
  });
});

describe('checksVerdict', () => {
  it('is ready when the required checks passed', () => {
    assert.equal(checksVerdict([checkRun('all-checks-passed', 'SUCCESS')]).state, 'ready');
  });

  it('waits while a required check is missing or running', () => {
    assert.equal(checksVerdict([]).state, 'wait');
    assert.equal(checksVerdict([checkRun('Static checks', 'SUCCESS')]).state, 'wait');
    assert.equal(checksVerdict([checkRun('all-checks-passed', null)]).state, 'wait');
  });

  it('fails when a required check failed or was cancelled', () => {
    assert.equal(checksVerdict([checkRun('all-checks-passed', 'FAILURE')]).state, 'fail');
    assert.equal(checksVerdict([checkRun('all-checks-passed', 'CANCELLED')]).state, 'fail');
  });

  it('ignores checks that are not required', () => {
    const rollup = [checkRun('all-checks-passed', 'SUCCESS'), checkRun('Analyze (actions)', 'FAILURE')];
    assert.equal(checksVerdict(rollup).state, 'ready');
  });

  it('goes by the latest run of a check', () => {
    const rerunPassed = [
      checkRun('all-checks-passed', 'FAILURE', '2026-12-08T00:00:00Z'),
      checkRun('all-checks-passed', 'SUCCESS', '2026-12-08T01:00:00Z'),
    ];
    assert.equal(checksVerdict(rerunPassed).state, 'ready');
    const rerunRunning = [
      checkRun('all-checks-passed', 'SUCCESS', '2026-12-08T00:00:00Z'),
      checkRun('all-checks-passed', null, '2026-12-08T01:00:00Z'),
    ];
    assert.equal(checksVerdict(rerunRunning).state, 'wait');
  });

  it('reads commit statuses', () => {
    /** @param {string} state */
    const status = (state) => [{ __typename: 'StatusContext', context: 'all-checks-passed', state }];
    assert.equal(checksVerdict(status('SUCCESS')).state, 'ready');
    assert.equal(checksVerdict(status('PENDING')).state, 'wait');
    assert.equal(checksVerdict(status('ERROR')).state, 'fail');
  });
});

describe('prVerdict', () => {
  it('is ready and needs approval when checks passed but nobody approved', () => {
    assert.deepEqual(prVerdict(prState()), {
      state: 'ready',
      reason: 'checks passed, needs approval',
      needsApproval: true,
    });
  });

  it("doesn't approve again when already approved or no review is required", () => {
    for (const reviewDecision of ['APPROVED', '']) {
      const verdict = prVerdict(prState({ reviewDecision, mergeStateStatus: 'CLEAN' }));
      assert.equal(verdict.state, 'ready', reviewDecision);
      assert.equal(verdict.state === 'ready' && verdict.needsApproval, false, reviewDecision);
    }
  });

  it('fails on a merge conflict, even before checks finish', () => {
    assert.equal(prVerdict(prState({ mergeable: 'CONFLICTING', statusCheckRollup: [] })).state, 'fail');
    assert.equal(prVerdict(prState({ mergeStateStatus: 'DIRTY' })).state, 'fail');
  });

  it('fails when changes were requested, or it is a draft or no longer open', () => {
    assert.equal(prVerdict(prState({ reviewDecision: 'CHANGES_REQUESTED' })).state, 'fail');
    assert.equal(prVerdict(prState({ isDraft: true })).state, 'fail');
    assert.equal(prVerdict(prState({ state: 'MERGED' })).state, 'fail');
  });

  it('fails when a required check failed', () => {
    assert.equal(prVerdict(prState({ statusCheckRollup: [checkRun('all-checks-passed', 'FAILURE')] })).state, 'fail');
  });

  it('waits for checks, for GitHub to work out mergeability, and for an out-of-date branch', () => {
    assert.equal(prVerdict(prState({ statusCheckRollup: [] })).state, 'wait');
    assert.equal(prVerdict(prState({ mergeable: 'UNKNOWN' })).state, 'wait');
    assert.equal(prVerdict(prState({ mergeStateStatus: 'BEHIND' })).state, 'wait');
  });
});

describe('releaseRunsVerdict', () => {
  const merged = 'b'.repeat(40);

  it('is ready when no run is queued or in progress', () => {
    assert.equal(releaseRunsVerdict([]).state, 'ready');
    assert.equal(releaseRunsVerdict([run('c', 'completed', 'success')]).state, 'ready');
  });

  it('waits while a run is queued or in progress', () => {
    assert.equal(releaseRunsVerdict([run('c', 'queued')]).state, 'wait');
    assert.equal(releaseRunsVerdict([run('c', 'in_progress'), run('d', 'completed', 'success')]).state, 'wait');
  });

  it("waits for the merge commit's run to appear and complete", () => {
    assert.equal(releaseRunsVerdict([run('c', 'completed', 'success')], merged).state, 'wait');
    assert.equal(releaseRunsVerdict([run(merged, 'in_progress')], merged).state, 'wait');
    assert.equal(releaseRunsVerdict([run(merged, 'completed', 'success')], merged).state, 'ready');
  });

  it("fails when the merge commit's run didn't succeed", () => {
    assert.equal(releaseRunsVerdict([run(merged, 'completed', 'failure')], merged).state, 'fail');
    assert.equal(releaseRunsVerdict([run(merged, 'completed', 'cancelled')], merged).state, 'fail');
  });

  it("still waits for a later run after the merge commit's run succeeded", () => {
    const runs = [run('c', 'queued'), run(merged, 'completed', 'success')];
    assert.equal(releaseRunsVerdict(runs, merged).state, 'wait');
  });
});

describe('parseOptions', () => {
  it('has defaults', () => {
    assert.deepEqual(parseOptions([]), {
      repo: undefined,
      dryRun: false,
      yes: false,
      intervalMs: 30_000,
      timeoutMs: 3_600_000,
      packages: [],
    });
  });

  it('reads options and package names', () => {
    const options = parseOptions(['--repo', 'o/r', '--dry-run', '--interval', '5', '--timeout', '2', 'login']);
    assert.deepEqual(options, {
      repo: 'o/r',
      dryRun: true,
      yes: false,
      intervalMs: 5000,
      timeoutMs: 120_000,
      packages: ['login'],
    });
  });

  it('rejects an unknown option or a bad number', () => {
    assert.throws(() => parseOptions(['--admin']), /Unknown option/);
    assert.throws(() => parseOptions(['--interval', 'soon']), /--interval/);
    assert.throws(() => parseOptions(['--timeout', '0']), /--timeout/);
  });
});
