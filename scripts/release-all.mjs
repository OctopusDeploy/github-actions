// Merges the open release PRs one at a time, so many Actions can be released
// in one go.
//
//   node scripts/release-all.mjs --dry-run                list the release PRs and what it would do
//   node scripts/release-all.mjs                          approve and merge every release PR, after asking
//   node scripts/release-all.mjs login await-task-action  only these packages' release PRs
//
// Options:
//
//   --repo <owner/name>   default: the repository gh sees in the current directory
//   --dry-run             change nothing
//   --yes                 don't ask for confirmation
//   --interval <seconds>  how often to poll GitHub, default 30
//   --timeout <minutes>   how long each wait can take, default 60
//
// Every release PR changes .release-please-manifest.json, so merging one makes
// the others stale. Release Please rebuilds and force-pushes them on its next
// run, then test.yml has to pass again on each new head, and an approval may be
// dismissed. So for each release PR, in package order, this:
//
// 1. Waits until no release-please.yml run on main is queued or in progress.
//    After a merge, it waits for the run on the merge commit and stops if that
//    run didn't succeed.
// 2. Waits until the PR's required checks have passed on its current head. If
//    the head moves, it starts the wait again.
// 3. Approves the PR as you, unless it's already approved.
// 4. Merges it with a squash, only if the head is still the one it checked.
//
// It stops, and exits non-zero, on a failed check, a merge conflict, a failed
// Release Please run or a timeout. It only merges the release PRs it listed when
// it started. It never uses --admin or auto-merge.
//
// It needs the gh CLI, logged in as someone who can approve and merge. GitHub
// doesn't let you approve your own PR, so it stops straight away if you are the
// author of a release PR.

import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

export const RELEASE_LABEL = 'autorelease: pending';
export const BASE_BRANCH = 'main';
export const BRANCH_PREFIX = 'release-please--';
export const RELEASE_WORKFLOW = 'release-please.yml';
/** Checks that must pass on a release PR's head before it's merged. */
export const REQUIRED_CHECKS = ['all-checks-passed'];

/**
 * @typedef {object} ReleasePr
 * @property {number} number
 * @property {string} title
 * @property {string} url
 * @property {string} headRefName
 * @property {string} baseRefName
 * @property {boolean} isDraft
 * @property {{ login: string }} author
 * @property {{ name: string }[]} labels
 */

/**
 * One entry of a PR's statusCheckRollup: a check run from GitHub Actions or a
 * commit status from elsewhere.
 *
 * @typedef {object} Check
 * @property {string} [__typename] 'CheckRun' or 'StatusContext'.
 * @property {string} [name] A check run's name.
 * @property {string} [status] A check run's status, such as QUEUED, IN_PROGRESS or COMPLETED.
 * @property {string | null} [conclusion] A completed check run's conclusion, such as SUCCESS or FAILURE.
 * @property {string} [startedAt]
 * @property {string} [context] A commit status's name.
 * @property {string} [state] A commit status's state: EXPECTED, PENDING, SUCCESS, FAILURE or ERROR.
 */

/**
 * @typedef {object} PrState
 * @property {number} number
 * @property {string} state OPEN, CLOSED or MERGED.
 * @property {string} headRefOid
 * @property {boolean} isDraft
 * @property {string} mergeable MERGEABLE, CONFLICTING or UNKNOWN.
 * @property {string} mergeStateStatus Such as CLEAN, BLOCKED, BEHIND or DIRTY.
 * @property {string} reviewDecision APPROVED, REVIEW_REQUIRED, CHANGES_REQUESTED, or empty if no review is required.
 * @property {Check[]} statusCheckRollup
 */

/**
 * @typedef {object} WorkflowRun
 * @property {number} databaseId
 * @property {string} headSha
 * @property {string} status Such as queued, in_progress or completed.
 * @property {string} conclusion Such as success or failure, or empty until it completes.
 * @property {string} url
 */

/**
 * @typedef {{ state: 'wait', reason: string } | { state: 'fail', reason: string }} NotReady
 * @typedef {NotReady | { state: 'ready', reason: string }} Verdict
 * @typedef {NotReady | { state: 'ready', reason: string, needsApproval: boolean }} PrVerdict
 */

/**
 * @param {string} branch A release PR's head branch.
 * @returns {string | undefined} The package it releases, from a branch such as release-please--branches--main--components--login.
 */
export function packageOfBranch(branch) {
  return /^release-please--branches--[^/]+?--components--(.+)$/.exec(branch)?.[1];
}

/**
 * @param {ReleasePr} pr
 * @returns {string} The package it releases, or its branch if that doesn't name one.
 */
export function packageOfPr(pr) {
  return packageOfBranch(pr.headRefName) ?? pr.headRefName;
}

/**
 * Picks the open release PRs and orders them by package.
 *
 * @param {ReleasePr[]} prs Open PRs.
 * @param {string[]} [packages] Only these packages' release PRs. All of them if empty.
 * @returns {ReleasePr[]}
 */
export function selectReleasePrs(prs, packages = []) {
  const wanted = new Set(packages);
  return prs
    .filter(
      (pr) =>
        pr.baseRefName === BASE_BRANCH &&
        pr.headRefName.startsWith(BRANCH_PREFIX) &&
        pr.labels.some((label) => label.name === RELEASE_LABEL),
    )
    .filter((pr) => wanted.size === 0 || wanted.has(packageOfPr(pr)))
    .sort((a, b) => packageOfPr(a).localeCompare(packageOfPr(b)) || a.number - b.number);
}

/**
 * @param {ReleasePr[]} prs
 * @param {string[]} packages
 * @returns {string[]} The packages that have no release PR among prs.
 */
export function missingPackages(prs, packages) {
  const found = new Set(prs.map(packageOfPr));
  return packages.filter((name) => !found.has(name));
}

/**
 * @param {ReleasePr[]} prs
 * @param {string} login
 * @returns {ReleasePr[]} The PRs that login opened, which login can't approve.
 */
export function authoredBy(prs, login) {
  return prs.filter((pr) => pr.author.login.toLowerCase() === login.toLowerCase());
}

/**
 * @param {Check} check
 * @returns {'pending' | 'success' | 'failure'}
 */
function outcomeOf(check) {
  if (check.__typename === 'StatusContext') {
    if (check.state === 'SUCCESS') return 'success';
    if (check.state === 'FAILURE' || check.state === 'ERROR') return 'failure';
    return 'pending';
  }
  if (check.status !== 'COMPLETED') return 'pending';
  // NEUTRAL and SKIPPED count as passing, as they do for branch protection.
  return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion ?? '') ? 'success' : 'failure';
}

/**
 * Reads a head commit's check rollup for the required checks. A check that
 * appears more than once, for example after a re-run, counts by its latest run.
 *
 * @param {Check[]} rollup
 * @param {string[]} [required]
 * @returns {Verdict}
 */
export function checksVerdict(rollup, required = REQUIRED_CHECKS) {
  /** @type {string[]} */
  const pending = [];
  /** @type {string[]} */
  const failed = [];

  for (const name of required) {
    const latest = rollup
      .filter((check) => (check.name ?? check.context) === name)
      .sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''))[0];
    const outcome = latest === undefined ? 'pending' : outcomeOf(latest);
    if (outcome === 'failure') failed.push(name);
    if (outcome === 'pending') pending.push(name);
  }

  if (failed.length > 0) return { state: 'fail', reason: `failed: ${failed.join(', ')}` };
  if (pending.length > 0) return { state: 'wait', reason: `waiting for checks: ${pending.join(', ')}` };
  return { state: 'ready', reason: 'required checks passed' };
}

/**
 * Decides whether a release PR can be approved and merged now.
 *
 * @param {PrState} pr
 * @param {string[]} [required]
 * @returns {PrVerdict}
 */
export function prVerdict(pr, required = REQUIRED_CHECKS) {
  if (pr.state !== 'OPEN') return { state: 'fail', reason: `it is ${pr.state.toLowerCase()}` };
  if (pr.isDraft) return { state: 'fail', reason: 'it is a draft' };
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') {
    return { state: 'fail', reason: 'it has a merge conflict' };
  }
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return { state: 'fail', reason: 'a reviewer requested changes' };

  const checks = checksVerdict(pr.statusCheckRollup, required);
  if (checks.state !== 'ready') return checks;

  // GitHub works these out in the background after a push.
  if (pr.mergeable !== 'MERGEABLE') return { state: 'wait', reason: 'waiting for GitHub to check it can merge' };
  if (pr.mergeStateStatus === 'BEHIND')
    return { state: 'wait', reason: `waiting for it to be updated from ${BASE_BRANCH}` };

  const needsApproval = pr.reviewDecision === 'REVIEW_REQUIRED';
  return { state: 'ready', reason: needsApproval ? 'checks passed, needs approval' : 'checks passed', needsApproval };
}

/**
 * Decides whether Release Please has finished on main.
 *
 * @param {WorkflowRun[]} runs Recent release-please.yml runs on main.
 * @param {string} [mergeSha] The commit just merged, whose run must have completed.
 * @returns {Verdict}
 */
export function releaseRunsVerdict(runs, mergeSha) {
  if (mergeSha !== undefined) {
    const own = runs.find((run) => run.headSha === mergeSha);
    if (own === undefined)
      return { state: 'wait', reason: `waiting for Release Please to start on ${short(mergeSha)}` };
    if (own.status !== 'completed') return { state: 'wait', reason: `waiting for Release Please run ${own.url}` };
    if (own.conclusion !== 'success') {
      return { state: 'fail', reason: `Release Please run ${own.url} on ${short(mergeSha)} ended ${own.conclusion}` };
    }
  }

  const active = runs.filter((run) => run.status !== 'completed');
  if (active.length > 0) {
    return { state: 'wait', reason: `waiting for Release Please runs: ${active.map((run) => run.url).join(', ')}` };
  }
  return { state: 'ready', reason: 'Release Please is idle' };
}

/** @param {string} sha */
function short(sha) {
  return sha.slice(0, 7);
}

/** Thrown to stop with a message and a non-zero exit. */
export class Stop extends Error {}

/** @param {string} message */
function log(message) {
  console.log(`${new Date().toISOString()} ${message}`);
}

/**
 * @param {string[]} args
 * @returns {string}
 */
function gh(args) {
  try {
    return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const stderr = /** @type {{ stderr?: string }} */ (error).stderr?.trim();
    throw new Stop(`gh ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`);
  }
}

/**
 * @param {string[]} args
 * @returns {any}
 */
function ghJson(args) {
  return JSON.parse(gh(args));
}

/**
 * @param {string} repo
 * @returns {ReleasePr[]}
 */
function listOpenReleasePrs(repo) {
  return ghJson([
    'pr',
    'list',
    '--repo',
    repo,
    '--state',
    'open',
    '--base',
    BASE_BRANCH,
    '--label',
    RELEASE_LABEL,
    '--limit',
    '100',
    '--json',
    'number,title,url,headRefName,baseRefName,isDraft,author,labels',
  ]);
}

/**
 * @param {string} repo
 * @param {number} number
 * @returns {PrState}
 */
function viewPr(repo, number) {
  return ghJson([
    'pr',
    'view',
    String(number),
    '--repo',
    repo,
    '--json',
    'number,state,headRefOid,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup',
  ]);
}

/**
 * @param {string} repo
 * @returns {WorkflowRun[]}
 */
function listReleaseRuns(repo) {
  return ghJson([
    'run',
    'list',
    '--repo',
    repo,
    '--workflow',
    RELEASE_WORKFLOW,
    '--branch',
    BASE_BRANCH,
    '--limit',
    '20',
    '--json',
    'databaseId,headSha,status,conclusion,url',
  ]);
}

/**
 * @typedef {object} WaitOptions
 * @property {number} intervalMs
 * @property {number} timeoutMs
 */

/**
 * Polls until check returns ready, logging each new reason it waits for.
 *
 * @template {{ state: string, reason: string }} T
 * @param {string} what What it's waiting for, for the timeout message.
 * @param {() => T} check
 * @param {WaitOptions} options
 * @returns {Promise<T>} The ready verdict.
 */
async function waitFor(what, check, { intervalMs, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  let lastReason = '';
  for (;;) {
    const verdict = check();
    if (verdict.state === 'fail') throw new Stop(`${what}: ${verdict.reason}`);
    if (verdict.state === 'ready') return verdict;
    if (verdict.reason !== lastReason) log(`  ${verdict.reason}`);
    lastReason = verdict.reason;
    if (Date.now() + intervalMs > deadline) {
      throw new Stop(`${what}: timed out after ${timeoutMs / 60000} minutes, still ${verdict.reason}`);
    }
    await sleep(intervalMs);
  }
}

/**
 * Waits for the PR's checks on its current head, starting again if the head moves.
 *
 * @param {string} repo
 * @param {ReleasePr} pr
 * @param {WaitOptions} options
 * @returns {Promise<{ sha: string, needsApproval: boolean }>}
 */
async function waitForPr(repo, pr, options) {
  const label = `#${pr.number} (${packageOfPr(pr)})`;
  /** @type {string | undefined} */
  let sha;
  const verdict = await waitFor(
    label,
    () => {
      const state = viewPr(repo, pr.number);
      if (state.headRefOid !== sha) {
        if (sha !== undefined) log(`  head moved to ${short(state.headRefOid)}, waiting again`);
        sha = state.headRefOid;
      }
      return prVerdict(state);
    },
    options,
  );
  if (verdict.state !== 'ready' || sha === undefined) throw new Error('unreachable');
  return { sha, needsApproval: verdict.needsApproval };
}

/**
 * @param {string} repo
 * @param {number} number
 * @param {WaitOptions} options
 * @returns {Promise<string>} The merge commit.
 */
async function mergeCommitOf(repo, number, options) {
  /** @type {string | undefined} */
  let sha;
  await waitFor(
    `#${number}`,
    () => {
      /** @type {{ state: string, mergeCommit: { oid: string } | null }} */
      const pr = ghJson(['pr', 'view', String(number), '--repo', repo, '--json', 'state,mergeCommit']);
      sha = pr.mergeCommit?.oid;
      return pr.state === 'MERGED' && sha
        ? { state: 'ready', reason: 'merged' }
        : { state: 'wait', reason: 'waiting for the merge to complete' };
    },
    options,
  );
  if (sha === undefined) throw new Error('unreachable');
  return sha;
}

/** @param {string} question */
async function confirm(question) {
  if (!process.stdin.isTTY) throw new Stop('No terminal to confirm in. Run it with --yes, or --dry-run.');
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await prompt.question(`${question} [y/N] `)).trim());
  } finally {
    prompt.close();
  }
}

/**
 * @param {string[]} argv
 */
export function parseOptions(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        repo: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        yes: { type: 'boolean', default: false },
        interval: { type: 'string', default: '30' },
        timeout: { type: 'string', default: '60' },
      },
    });
  } catch (error) {
    throw new Stop(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  const interval = Number(values.interval);
  const timeout = Number(values.timeout);
  if (!(interval > 0)) throw new Stop(`--interval must be a positive number of seconds, not ${values.interval}`);
  if (!(timeout > 0)) throw new Stop(`--timeout must be a positive number of minutes, not ${values.timeout}`);
  return {
    repo: values.repo,
    dryRun: values['dry-run'],
    yes: values.yes,
    intervalMs: interval * 1000,
    timeoutMs: timeout * 60_000,
    packages: positionals,
  };
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const repo = options.repo ?? gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();
  const login = gh(['api', 'user', '--jq', '.login']).trim();

  const prs = selectReleasePrs(listOpenReleasePrs(repo), options.packages);
  const missing = missingPackages(prs, options.packages);
  if (missing.length > 0) throw new Stop(`No open release PR for ${missing.join(', ')}`);

  if (prs.length === 0) {
    log(`No open release PRs in ${repo}.`);
    return;
  }
  log(`Release PRs in ${repo}, in the order they'd merge:`);
  for (const pr of prs) log(`  #${pr.number} ${pr.title} (${pr.url})`);

  const own = authoredBy(prs, login);
  if (own.length > 0) {
    throw new Stop(
      `You (${login}) opened ${own.map((pr) => `#${pr.number}`).join(', ')}, and GitHub doesn't let you approve your own PR. ` +
        'Someone else has to run this, or the Release Please token has to belong to someone else.',
    );
  }

  if (options.dryRun) {
    try {
      log(releaseRunsVerdict(listReleaseRuns(repo)).reason);
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      log(`Can't read the Release Please runs. ${error.message}`);
    }
    for (const pr of prs) {
      const verdict = prVerdict(viewPr(repo, pr.number));
      const status = { ready: 'is ready', wait: 'would wait', fail: 'would stop' }[verdict.state];
      log(`  #${pr.number} ${status}: ${verdict.reason}`);
    }
    log('Dry run, so nothing changed. It would wait for each PR to be ready, approve it if needed, then merge it.');
    return;
  }

  if (!options.yes && !(await confirm(`Approve as ${login} and merge these ${prs.length} PRs, one at a time?`))) {
    throw new Stop('Cancelled.');
  }

  /** @type {string | undefined} */
  let mergeSha;
  const remaining = new Set(prs.map(packageOfPr));
  while (remaining.size > 0) {
    log(
      mergeSha === undefined ? 'Checking Release Please is idle' : `Waiting for Release Please on ${short(mergeSha)}`,
    );
    await waitFor('Release Please', () => releaseRunsVerdict(listReleaseRuns(repo), mergeSha), options);

    const next = selectReleasePrs(listOpenReleasePrs(repo), [...remaining])[0];
    if (next === undefined) {
      throw new Stop(`The release PRs for ${[...remaining].join(', ')} are no longer open.`);
    }
    if (authoredBy([next], login).length > 0)
      throw new Stop(`You (${login}) opened #${next.number}, so can't approve it.`);

    log(`#${next.number} ${next.title}`);
    const { sha, needsApproval } = await waitForPr(repo, next, options);
    if (needsApproval) {
      log(`  approving ${short(sha)}`);
      gh(['pr', 'review', String(next.number), '--repo', repo, '--approve']);
    }
    log(`  merging ${short(sha)}`);
    gh(['pr', 'merge', String(next.number), '--repo', repo, '--squash', '--match-head-commit', sha]);
    mergeSha = await mergeCommitOf(repo, next.number, options);
    log(`  merged as ${short(mergeSha)}`);
    remaining.delete(packageOfPr(next));
  }

  log('Waiting for the last Release Please run');
  await waitFor('Release Please', () => releaseRunsVerdict(listReleaseRuns(repo), mergeSha), options);
  log(`Merged ${prs.length} release PRs.`);
}

if (import.meta.main) {
  main().catch((/** @type {unknown} */ error) => {
    if (error instanceof Stop) {
      log(`Stopped: ${error.message}`);
    } else {
      console.error(error);
    }
    process.exitCode = 1;
  });
}
