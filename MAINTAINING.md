# Maintaining

For the Octopus team. [CONTRIBUTING.md](CONTRIBUTING.md) covers building, testing and opening a pull request. This covers what happens after that: releases, distribution, fork pull requests, dependency updates, the Octopus Server image, failed nightly runs and moving an Action in.

The [project plan](https://confluence.hq.octopus.com/wiki/spaces/RND/pages/4910612986/Project+plan+Convert+GitHub+Actions+to+a+monorepo) has the design and the reasons for it.

## Repository controls

| Control                                                                                                    | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Branch protection on `main`                                                                                | A pull request with one approval, admins included. Any approval counts, including one from GitHub Actions: the repository is exempt from code-owner review so that `renovate-approve.yml` can approve Renovate pull requests, as in our other repositories. Required checks `All checks passed`, `Validate PR title` and `CodeQL`, with branches up to date. Applied every hour from our team config in [GithubBranchProtections](https://github.com/OctopusDeploy/GithubBranchProtections).                                                                      |
| Merge settings                                                                                             | Squash only, with the pull request title as the commit message. Auto-merge allowed. Branches deleted on merge.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| [Restrict tag operations](https://github.com/OctopusDeploy/github-actions/settings/rules/28981088) ruleset | Nobody can create, move or delete a tag, except `team-github-bot`, the account Release Please creates releases as. So every release tag is one Release Please made on `main`.                                                                                                                                                                                                                                                                                                                                                                                     |
| `Distribution` environment                                                                                 | Holds `ACTIONS_DISTRIBUTION_APP_PRIVATE_KEY`. Only `main` can use it, so a workflow changed on another branch, or run from a tag, can't read it.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Release Please` environment                                                                               | Holds `RELEASE_PLEASE_GITHUB_TOKEN`. Only `main` can use it, for the same reason.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Distribution repositories                                                                                  | The `Distribution lock: branches` and `Distribution lock: tags` rulesets block every change to every branch and tag, except from the `Actions Distribution` GitHub App. `scripts/lock-distribution-repo.sh` creates them and checks them, and running it again puts them back: GithubBranchProtections ignores these repositories, so nothing else does. The script disables GitHub Actions. After [closing out](#closing-out), issues are disabled, `team-big-mouth-billy-bass-admin` has admin and every other team has read, and there are no Actions secrets. |

Credentials:

| Name                                                                              | Kind                                               | Used by                                                                                                    |
| --------------------------------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `ACTIONS_DISTRIBUTION_APP_CLIENT_ID`, `ACTIONS_DISTRIBUTION_APP_PRIVATE_KEY`      | Variable, secret of the `Distribution` environment | `distribute-release.yml`                                                                                   |
| `RELEASE_PLEASE_GITHUB_TOKEN`                                                     | Secret of the `Release Please` environment         | `release-please.yml`                                                                                       |
| `RENOVATE_GITHUB_TOKEN`                                                           | Secret                                             | Renovate                                                                                                   |
| `DB_IMAGE_SA_PASSWORD`, `OD_IMAGE_ADMIN_API_KEY`, `OCTOPUS_SERVER_BASE64_LICENSE` | Secrets                                            | `test.yml` and `smoke-test.yml`                                                                            |
| `OCTOPUS_SERVER_TAG`                                                              | Variable, usually unset                            | `test.yml` and `smoke-test.yml`. See [Pinning the Octopus Server image](#pinning-the-octopus-server-image) |

SecOps created the App and both `team-github-bot` tokens. Their credentials are in the `Actions Distribution - Github App Credentials` item in the Team Devex 1Password vault.

## Releasing

1. Pull requests merge to `main` with [Conventional Commit](https://www.conventionalcommits.org/) titles. See [Pull requests](CONTRIBUTING.md#pull-requests).
2. `.github/workflows/release-please.yml` runs [Release Please](https://github.com/googleapis/release-please) on every push to `main`. It opens or updates a release pull request, `chore(main): release <package> X.Y.Z`, for each package with releasable changes.
3. Review the release pull request: the version, the `CHANGELOG.md` entry, and the `@vN` lines in `README.md` and `smoke-test/action.yml` if it's a major. You can edit the changelog in the pull request before merging. Approve and merge it. `All checks passed` runs every test level for that package first.
4. On that push, Release Please creates the `<package>-vX.Y.Z` tag and GitHub release.
5. The same run then calls `distribute-release.yml` for each release it created, which publishes it to `OctopusDeploy/<package>` and then runs the package's smoke test. See [Distribution](#distribution).
6. Check the run passed. If it fails, GitHub emails whoever merged the release pull request. For a package's first release from this repository, or after a change to the release workflows, also [check the distribution](#checking-a-distribution).

Release Please config is in `release-please-config.json`, and each package's current version in `.release-please-manifest.json`.

- Each package gets its own release pull request, so one Action's release doesn't wait for another's. Tags are `<package>-vX.Y.Z`, the format `import-package.sh` gives the imported tags, so Release Please finds each package's last release.
- The version bump comes from the titles of the pull requests merged since the last release that change files under `packages/<package>/`. A shared change, such as a dependency bump, opens one release pull request per package it touches. Branches must be up to date, so after merging one, any other open pull requests will be updated. Wait for the CI checks to complete before merging the next one.
- Only Action packages are listed. A shared package such as `test-fixtures` is never released. `convert-package.sh` registers a package when it converts it, and `scripts/release-please-config.test.mjs` fails if an Action is missing or anything else is listed.
- Each package's `README.md` is in its `extra-files`, and so is `smoke-test/action.yml` if it has a workflow test. Each of the package's own `uses: OctopusDeploy/<package>@vN` lines ends with `# x-release-please-major`, and Release Please updates the major on those lines in the release pull request. The comment has to be on the line itself: a block annotation would change every number in it. It can't go on any other line, such as `@v4.0.8` or another Action's `uses:`, because Release Please would change the wrong number, and the test fails if it does.
- The workflow uses `RELEASE_PLEASE_GITHUB_TOKEN` rather than `GITHUB_TOKEN`, because GitHub doesn't start workflows for pull requests that `GITHUB_TOKEN` creates, and release pull requests need `test.yml` to pass. Its account, `team-github-bot`, is also the only one the tag ruleset lets create tags.
- It doesn't use the `node-workspace` plugin. A release pull request bumps the version in the package's `package.json` but not in the root `package-lock.json`. `npm ci` accepts that, and the next `npm install` updates the lockfile. By default the plugin merges every package's release pull request into one. Even without that, its lockfile change would make every package affected, so each release pull request would test all of them.
- Don't create tags or releases by hand. The tag ruleset stops you, and a release that Release Please didn't make would confuse its next run.
- There's no rollback. If a release breaks an Action, fix forward with a new release.

## Distribution

`.github/workflows/distribute-release.yml` publishes each release to its distribution repository, `OctopusDeploy/<package>`, which is what `uses: OctopusDeploy/<package>@vN` runs. `release-please.yml` calls it for each release it creates, each in its own job. You can also run it by hand from `main` with a monorepo release tag, such as `await-task-action-v4.1.0`. The git work is in `scripts/distribute-release.sh`.

- It commits exactly `action.yml`, `README.md`, `CHANGELOG.md`, `LICENSE` and `dist/` as `Release vX.Y.Z`, without the README's `# x-release-please-major` comments. The commit goes on the default branch if it's the repository's highest release. A backport follows the release before it, and is only reachable from its tags. A backport onto a release from before this repository fails before pushing anything: that release still has the old `.github/workflows/`, which the App can't delete. None of the old repositories has ever shipped a backport.
- It creates `vX.Y.Z`, and moves `vX.Y` and `vX` only if this release is the highest in their line, so a backport never pulls a floating tag backwards and other majors are never touched. The branch and tags change in one atomic push, so a failed run changes nothing.
- It creates a full GitHub release with the monorepo release's notes, marked latest only if it's the highest version, then calls `smoke-test.yml` for the package's major. Marketplace picks up the new release from there. Smoke tests only cover each package's current major, so after a backport to an older major the smoke test tests nothing and warns.
- It pushes with a token from the `Actions Distribution` GitHub App, limited to that repository's contents. It can't change workflow files, so the old `.github/workflows/` must be removed from the default branch with a pull request before the first release. That happens in the [cutover](#cutting-over). If it's still there, the run fails before pushing anything.
- Only reviewed code can be distributed. The `Distribution` environment only allows `main`, so the workflow and its scripts always run from `main`, never from a tag or another branch. The release tag must be on `main` too. The scripts come from the workflow's own commit, not from the release.
- It runs as part of the Release Please run for the merge, so if it fails, GitHub emails whoever merged the release pull request, or turned on auto-merge for it. That's GitHub's default for failed runs someone triggered, unless they've turned it off in their notification settings. After a re-run, it emails whoever re-ran it.
- One run at a time per distribution repository. If a third release for the same repository is waiting, it replaces the second, and the second has to be [run again by hand](#re-running-a-distribution).

### Checking a distribution

- The distribution repository holds exactly `action.yml`, `README.md`, `CHANGELOG.md`, `LICENSE` and `dist/`, and the README starts with the banner pointing here.
- `vX.Y.Z`, `vX.Y` and `vX` point at the `Release vX.Y.Z` commit, unless it's a backport.
- The GitHub release is published and marked latest, unless it's a backport.
- If the package has a workflow test, the smoke test ran against `@vX` and passed: the run has a job ending `Smoke test / Smoke test (<package>)` that succeeded. A run that only warns that the package has no smoke test tested nothing. If the conversion's `TODO.md` listed a workflow test to port, it wasn't ported: port it and release again. If the old repository had none, check the package is on its test-gap ticket.
- [Marketplace](https://github.com/marketplace?type=actions&query=octopusdeploy) shows the new version.

```bash
gh api repos/OctopusDeploy/<package>/git/matching-refs/tags/v<major> --jq '.[] | "\(.ref) \(.object.sha)"'
gh release view --repo OctopusDeploy/<package>
```

### Re-running a distribution

Re-run a distribution when its run failed, when it was replaced by a later release while waiting, or when the smoke test failed for a reason that has since been fixed outside the release, such as the server image.

- If the run failed, open the Release Please run and use **Re-run failed jobs**. Each release has its own job, so this only re-runs the releases that failed.
- Otherwise, run it from `main` with the monorepo release tag:

  ```bash
  gh workflow run distribute-release.yml --repo OctopusDeploy/github-actions --ref main -f tag=<package>-vX.Y.Z
  ```

Running it again for the same release changes nothing, or finishes what an earlier run didn't. It fails if `vX.Y.Z` already exists in the distribution repository with other files. Don't try to change a published release: release a new version instead.

To re-run only the smoke test, run `smoke-test.yml` for the package:

```bash
gh workflow run smoke-test.yml --repo OctopusDeploy/github-actions --ref main -f package=<package>
```

## Pull requests from a fork

GitHub gives no secrets to a pull request from a fork, so it runs `static` and `local-tests` only. If it changes a package whose tests need an Octopus Server, `All checks passed` fails and the pull request can't merge. Never work around this with `pull_request_target`, which would run the fork's code with our secrets.

To run the full tests, push the contributor's commits to a branch here and open a pull request from it:

1. Review every change first, especially to `.github/`, `scripts/`, `package.json` scripts, test setup and fixtures. Once it's in this repository, its workflows run with the test server's secrets.
2. Check out the pull request and push it to a branch here:

   ```bash
   gh pr checkout <number> --repo OctopusDeploy/github-actions
   git push origin HEAD:refs/heads/fork-pr/<number>
   ```

3. Open a pull request from that branch, with the same title, linking the original:

   ```bash
   gh pr create --repo OctopusDeploy/github-actions --head fork-pr/<number> --title "<original title>" --body "Runs the full tests for #<number>, from a fork."
   ```

4. Someone other than you approves it, as with any pull request. When it's green, squash merge it. The squash commit's message body is blank by default, so check it has a `Co-authored-by: <name> <email>` line for each contributor, and add any that's missing. Otherwise only you are credited on `main`.
5. Close the original pull request with a link to the merged one, and thank the contributor.

If the contributor pushes more commits, review them and push again to the same branch. If a fork pull request only changes packages that don't need a server, it runs every test it needs and merges as usual.

## Dependencies

[Renovate](https://docs.renovatebot.com/) runs nightly at 3am Brisbane time, and on demand, through `.github/workflows/renovate.yml`. That and `.github/workflows/renovate-approve.yml` only call the team's shared workflows in [`OctopusDeploy/team-bmbb-renovate-config`](https://github.com/OctopusDeploy/team-bmbb-renovate-config), which also holds the dependency policy: the 2-day minimum release age, grouping and which updates auto-merge. Change the policy there, not here.

- `renovate-config.json5` extends the shared `github-action.json5` preset. Anything only this repository needs goes in `renovate-config.json5`.
- To see what Renovate would do without it creating branches or PRs, run the `Renovate` workflow by hand with **Dry run** ticked. Its log lists the updates it found. Only one Renovate run works at a time: one started during another waits for it.
- Renovate doesn't update the Node.js version (`.nvmrc`, the `--target=node24` in each package's `build` script and `runs: using:` in each `action.yml`), and skips `@types/node` majors. Move a Node.js major by hand, with `@types/node`, in one PR.
- Renovate updates a dependency in every `package.json` that uses it in one PR. Updates to a package's `dependencies` are `fix(deps):`, so Release Please then opens a release PR for each package it changed. Root devDependency and workflow updates are `chore(deps):` and don't release anything, except esbuild and TypeScript. Those build `dist/`, so they're `fix(deps):`, and only release the packages whose `dist/` they changed. If another update changes `dist/`, `Validate PR title` fails it: retitle it `fix(deps):`, and add the package to that rule in `renovate-config.json5`.
- After each npm update, Renovate runs `npm ci --ignore-scripts && npm run build` in the PR. The root `build` script builds every package, so the PR commits every changed `dist/index.js` and passes the `static` job's `dist/` check. Presets can't allow commands, so `allowedCommands` in `renovate-config.json5` allows exactly that command. If the preset's command changes, update `allowedCommands` to match, or Renovate PRs fail.
- Renovate runs as `team-github-bot` with the `RENOVATE_GITHUB_TOKEN` secret. `renovate-approve.yml` approves the PRs Renovate opted in to auto-merge, and withdraws the approval if anyone else pushes. Set the `RENOVATE_AUTOMERGE_PAUSED` organisation variable to `true` to stop new approvals, as described in the shared repository's README.

## Pinning the Octopus Server image

Integration, workflow and smoke tests run against `octopusdeploy/octopusdeploy:latest`, so a server regression can turn every server-backed pull request red. If that happens, pin the image to the last good version until the server is fixed. The `OCTOPUS_SERVER_TAG` repository variable sets the tag for both `test.yml` and `smoke-test.yml`.

1. Find the last good version. Compare the date the failures started with the [image tags](https://hub.docker.com/r/octopusdeploy/octopusdeploy/tags), and pick a full version tag, such as `2025.4.1234`, not a floating one.
2. Pin it:

   ```bash
   gh variable set OCTOPUS_SERVER_TAG --repo OctopusDeploy/github-actions --body <version>
   ```

3. Re-run the failed jobs to confirm the pin fixes them.
4. Report the regression to the team that owns it, and raise a Linear ticket to remove the pin, linking the report.
5. When a fixed server is released, remove the pin, and check the next nightly `test.yml` run passes:

   ```bash
   gh variable delete OCTOPUS_SERVER_TAG --repo OctopusDeploy/github-actions
   ```

Pin only temporarily. While it's pinned, nothing tests against the latest server.

## Failed nightly runs

Two workflows run nightly for every package:

| Workflow         | Runs at                  | Tests                                                                     |
| ---------------- | ------------------------ | ------------------------------------------------------------------------- |
| `test.yml`       | 19:00 UTC (5am Brisbane) | Every test level for every package, from `main`                           |
| `smoke-test.yml` | 20:00 UTC (6am Brisbane) | Every package's current major, as published: `OctopusDeploy/<package>@vN` |

They don't send alerts. A failure shows up in the team's daily [RepositoryHealthReport](https://github.com/OctopusDeploy/RepositoryHealthReport) at 22:00 UTC (8am Brisbane), Sunday to Thursday, under failing scheduled builds. The report looks at each workflow's most recent completed scheduled run.

1. Open the failed run and find the failing jobs.
2. Use **Re-run failed jobs** on that run, to rule out a flaky failure. A passing re-run of the scheduled run clears it from the report. A new manual run doesn't, because it isn't a scheduled run.
3. If it fails again, work out where the problem is:

   | Symptom                                                                                    | Likely cause                                                                             | Fix                                                                                                                                          |
   | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
   | Server-backed packages fail together, and `Wait for Octopus Server` or fixture setup fails | A server regression in `latest`                                                          | [Pin the server image](#pinning-the-octopus-server-image)                                                                                    |
   | `test.yml` fails for one package, with no change to it                                     | Something outside the repository changed, such as a dependency or an API                 | Fix it in a pull request, which releases the package as usual                                                                                |
   | `smoke-test.yml` fails but `test.yml` passes for the same package                          | The published release differs from `main`, or a floating tag points at the wrong release | [Check the distribution](#checking-a-distribution). Fix forward with a new release, or [re-run the distribution](#re-running-a-distribution) |
   | `static` fails                                                                             | `main` doesn't build, or `dist/` is stale                                                | Fix it in a pull request straight away. Every pull request fails until it's fixed                                                            |

4. Raise a Linear ticket for anything that isn't fixed the same day, and post in the team Slack channel if it blocks pull requests.

## Moving an Action in

One person takes an Action through every step, with Claude doing the scripted and TODO work. A person approves and merges every pull request, and each one needs a second person's approval.

The scripts print their usage with `--help`. Each one has a `--dry-run` that checks everything and changes nothing, and it's worth running first.

The old repository keeps its workflows until the cutover in step 12. The conversion finds the workflow tests to port in the imported `.github/workflows/`, and the old repository's pull requests need the checks those workflows report. The cutover then locks the old repository and releases from here in one sitting, so it's locked for only minutes before its first release from here. The freeze from step 5 still lasts until the cutover, so keep steps 6 to 11 moving.

| #   | Step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Done when                                                                                                                                                                                                                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Pre-flight:** if you aren't in one of the team admin groups, ask an L4 for admin on `github-actions` and the repository you're moving.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | You have admin on both.                                                                                                                                                                                                                                                                                   |
| 2   | **Pre-flight:** run [Knip](https://knip.dev/), then merge a `chore:` pull request in the old repository removing unused dependencies and dead files. Then run Renovate by hand, with `gh workflow run renovate.yml --repo OctopusDeploy/<package>`, so it closes its open pull requests for the dependencies Knip removed. Its schedule is nightly, so without this they stay open until step 15.                                                                                                                                                                                                                                            | Knip is clean, or exceptions are noted. Renovate has run since the merge.                                                                                                                                                                                                                                 |
| 3   | **Pre-flight:** review open issues and pull requests. Close those that are out of date, and note those to transfer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Transfer list recorded on the ticket.                                                                                                                                                                                                                                                                     |
| 4   | **Pre-flight:** merge any open Release Please pull request in the old repository. Doing it after Knip means the old repository's last release includes the clean-up. Freeze straight afterwards, so nothing else merges before the import.                                                                                                                                                                                                                                                                                                                                                                                                   | No open release pull request, so CHANGELOG links point to the right place.                                                                                                                                                                                                                                |
| 5   | **Freeze** the old repository: disable its Renovate and Release Please workflows, turn off auto-merge on its open pull requests, and tell the team that nothing merges to its default branch until the cutover. Leave its other workflows running. See [Freezing](#freezing).                                                                                                                                                                                                                                                                                                                                                                | Renovate and Release Please are disabled. No open pull request has auto-merge on.                                                                                                                                                                                                                         |
| 6   | **Import:** add yourself as a bypass in the [Restrict tag operations](https://github.com/OctopusDeploy/github-actions/settings/rules/28981088) ruleset. The import pushes the old release tags.                                                                                                                                                                                                                                                                                                                                                                                                                                              | You're listed as a bypass.                                                                                                                                                                                                                                                                                |
| 7   | **Import:** claim the import lock in the team Slack channel, and run `scripts/import-package.sh <package>`. It brings the old repository's history into `imported/<package>`, with its `vX.Y.Z` tags renamed `<package>-vX.Y.Z`, and opens the import pull request, which records the commit it imported.                                                                                                                                                                                                                                                                                                                                    | Import pull request open, and the script's tree-hash, commit-count and `--follow` checks pass.                                                                                                                                                                                                            |
| 8   | **Import:** remove yourself as a bypass in the ruleset. If the import is abandoned, delete its `<package>-v*` tags first, which also needs the bypass.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | You're no longer a bypass.                                                                                                                                                                                                                                                                                |
| 9   | **Merge the import** with `scripts/merge-import.sh <package>`, then release the lock. The repository only allows squash merging, which would collapse the history, so the script allows merge commits, merges with one, and always disallows them again. It needs admin, and refuses to merge unless the pull request is approved and green.                                                                                                                                                                                                                                                                                                 | Merge commit on `main`. Merge commits disallowed again. `git blame` on an imported file shows the original authors.                                                                                                                                                                                       |
| 10  | **Lint and format** the imported code in its own pull request. See [Formatting the import](#formatting-the-import). In a follow-up, add its squash commit to `.git-blame-ignore-revs` at the root, creating the file for the first import.                                                                                                                                                                                                                                                                                                                                                                                                   | Pull request merged, and `prettier --check` with the same options passes.                                                                                                                                                                                                                                 |
| 11  | **Convert:** on a new branch, run `scripts/convert-package.sh <package>`. It moves `imported/<package>` to `packages/<package>`, replaces the old tooling with the shared config, registers the package with Release Please and builds `dist/`. It commits but never pushes. Do what `packages/<package>/TODO.md` lists, fix the lint errors step 10 left (`TODO.md` doesn't list them), delete it, and merge a pull request with a `feat:` title, which drives the package's first release from here as a minor. Mark the release pull request it opens as a draft, with `gh pr ready --undo <number>`, so nobody merges it before step 13. | `All checks passed` is green with every existing test level. Runtime dependency versions are unchanged. `TODO.md` is deleted.                                                                                                                                                                             |
| 12  | **Cut over** the old repository in one sitting. See [Cutting over](#cutting-over).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | The old default branch was still at the imported commit when you started, and the `ci:` merge is the only commit since. `.github/workflows/` is gone from it. `scripts/lock-distribution-repo.sh` passed its checks.                                                                                      |
| 13  | **Release:** straight after the cutover, mark the package's release pull request ready with `gh pr ready <number>`, and merge it. See [Releasing](#releasing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `<package>-vX.Y.0` released, and `distribute-release.yml` succeeded.                                                                                                                                                                                                                                      |
| 14  | **Verify** the distribution. See [Checking a distribution](#checking-a-distribution).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Every check passes.                                                                                                                                                                                                                                                                                       |
| 15  | **Close out** the old repository: create a label named after the package, transfer the noted issues here with that label, close the remaining pull requests with a pointer here, and disable issues. Then take away what could still change it: give `team-big-mouth-billy-bass-admin` admin, remove `team-devex-admin`, where `team-github-bot`'s admin comes from, and lower every other team to read. Delete its Actions secrets, including `RENOVATE_GITHUB_TOKEN`, and variables. Check for deploy keys, webhooks and other Apps. See [Closing out](#closing-out).                                                                      | No open issues or pull requests, and issues disabled. `team-big-mouth-billy-bass-admin` has admin, `team-devex-admin` has no access, every other team has read, and `team-github-bot` has read at most. No Actions secrets or variables, deploy keys, webhooks or Apps other than `Actions Distribution`. |
| 16  | **Close out:** if you aren't in one of the team admin groups, give up the admin access from step 1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Access removed.                                                                                                                                                                                                                                                                                           |
| 17  | **Test gaps:** raise or update the Linear ticket for the package's missing test levels.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Ticket exists, or none is needed.                                                                                                                                                                                                                                                                         |

Imports run one at a time. `merge-import.sh` changes the repository's merge settings for everyone, and every import touches the root lockfile. Hold the import lock from step 7 until step 9 is done.

If a script stops, read its message: each one checks before it changes anything, and says what to fix. `convert-package.sh` stops on any file it doesn't recognise, which means this repository differs from the ones its rules came from. Decide what the file is, and add a rule to the script in its own pull request.

### Formatting the import

`imported/` is in `.prettierignore` and the ESLint config's ignores, so `npm run format:fix` and `npm run lint:fix` skip it. The import also still has the old repository's own Prettier and ESLint config, which both tools would pick up instead of the root's. So name the root config, and lift only the `imported/` ignore:

```bash
grep -v '^imported/$' .prettierignore > /tmp/prettierignore-import
npx eslint --no-ignore -c eslint.config.mjs --fix imported/<package>/src imported/<package>/__tests__
npx prettier --write --ignore-path /tmp/prettierignore-import --ignore-path .gitignore --config .prettierrc imported/<package>
```

Leave out `imported/<package>/__tests__` where tests live under `src/`. ESLint gets only the source folders, because `--no-ignore` also lifts the config's `dist/` ignore. Prettier gets a copy of `.prettierignore`, not `--ignore-path=`, which would also reformat the old `dist/`, `CHANGELOG.md` and `package-lock.json`. ESLint goes first, because its fixes can change formatting.

Commit only what the tools write, so the commit is safe to add to `.git-blame-ignore-revs`. ESLint still writes its fixes when errors remain and exits non-zero; leave those errors as they are, and list them in the pull request. `imported/` isn't linted in CI, so they wait for the conversion, where `lint:check` fails until they're fixed. Fixed here, they'd be hidden from `git blame` with the formatting. Running the two commands again on the import merge should reproduce the pull request's tree exactly.

If the format is left to the conversion, `convert-package.sh` reformats the whole package itself, and the reformat lands in the `feat:` commit, where `.git-blame-ignore-revs` can't skip it.

### Freezing

The old repository's default branch mustn't move between the import and the cutover: the cutover checks it's still at the commit the import recorded. Disabling Renovate stops new dependency pull requests, but the old repositories auto-merge Renovate pull requests, so an open one can still merge once its checks pass. Disabling Release Please means a change that merges anyway is never released there.

```bash
gh workflow list --repo OctopusDeploy/<package>
gh workflow disable renovate.yml --repo OctopusDeploy/<package>
gh workflow disable release-please.yml --repo OctopusDeploy/<package>
gh pr list --repo OctopusDeploy/<package> --json number,autoMergeRequest --jq '.[] | select(.autoMergeRequest) | .number'
gh pr merge <number> --disable-auto --repo OctopusDeploy/<package>
```

Every old repository names them `renovate.yml` and `release-please.yml`. Leave `renovate-approve.yml` running: it only approves Renovate pull requests, and with auto-merge off they don't merge. Dependabot can still open security update pull requests: leave them unmerged. Close the open Renovate pull requests if you'd rather: step 15 closes the rest.

### Cutting over

Before you start, open two pull requests and get them approved: one in [GithubBranchProtections](https://github.com/OctopusDeploy/GithubBranchProtections) that moves the old repository to `ignored_repositories` in our team config, and a `ci:` one in the old repository that removes `.github/workflows/`. The App can't change workflow files, so its first release can't delete them. The `ci:` pull request can't merge yet: the old repository requires checks that only its workflows report, and a pull request runs the workflow files from its own merge commit, so those checks never report.

Then, in one sitting:

1. Check the old default branch is still at the commit the import pull request's **Source** line records. If it moved, stop, and bring the change across in a pull request here first. Release Please is disabled in the old repository from step 5, so the change was never released there, and it releases from here instead.

   ```bash
   gh api repos/OctopusDeploy/<package>/commits/HEAD --jq .sha
   ```

2. Merge the GithubBranchProtections pull request, then delete the old repository's classic `main` protection. In that order: until the config change is in, the hourly run puts the protection back.
3. Merge the `ci:` pull request. With the classic protection gone, nothing waits for its checks. Then delete stale branches, such as `renovate/*` and branches whose pull requests are merged or closed, keeping any worth keeping for reference. After the lock, deleting a branch means turning the branch ruleset off and running the lock script again. Deleting a branch closes its pull request, so first comment on any still open with a pointer here.
4. Lock the old repository with `scripts/lock-distribution-repo.sh <package>`. It adds the branch and tag rulesets, with the `Actions Distribution` App as the only bypass actor, disables GitHub Actions, and checks the result. It stops before changing anything if steps 2 or 3 aren't done. See [Locking](#locking).
5. Merge the package's release pull request here (step 13).

### Locking

Once it's locked, the old repository is the distribution repository, and its rulesets are the only thing between it and everyone with write access to it. `scripts/lock-distribution-repo.sh <package>` sets them, so all 13 are the same:

- `Distribution lock: branches` and `Distribution lock: tags` cover every branch and every tag, and block creating, updating, force-pushing and deleting. The `Actions Distribution` App is the only bypass actor. Nobody else is, admins included.
- It disables GitHub Actions for the repository.
- Before it changes anything, it checks you have admin, `.github/workflows/` is gone from the default branch, the repository is in `ignored_repositories`, and the classic protection is gone. It stops if any isn't true, or if it can't read the GithubBranchProtections config to check. Once the lock is on, nobody but the App can change the branch, and the App can't change workflow files.
- Afterwards, it reads both rulesets back and fails on any difference from what it set, checks GitHub applies them to the default branch and Actions is disabled, and tries to create a branch and a tag, which must be rejected. If either is created, it deletes it again and fails. If the deletion rule stops that, it says how to delete it, and the next run stops until it's gone.

Nothing re-applies or compares the rulesets afterwards, and a repository admin can change them. Run the script again at any time: it updates its own two rulesets in place, by name, and checks them again. It never touches other rulesets, but lists them, including the organisation's, because one that requires pull requests would stop the App.

```bash
scripts/lock-distribution-repo.sh <package> --dry-run
scripts/lock-distribution-repo.sh <package>
```

### Closing out

Nobody pushes to the old repository after the lock, but anyone with write can still edit a release's notes or its latest flag, which Marketplace follows. Actions is disabled, so its secrets can't be used, but delete them anyway so no copy of a token is left behind.

1. Give `team-big-mouth-billy-bass-admin` admin, so the team leads keep it. Do this first, in case your own admin comes from a team you're about to change. Then remove `team-devex-admin`, which is where `team-github-bot`'s admin comes from, and lower every other team to read.

   ```bash
   gh api repos/OctopusDeploy/<package>/teams --jq '.[] | "\(.slug) \(.permission)"'
   gh api --method PUT orgs/OctopusDeploy/teams/team-big-mouth-billy-bass-admin/repos/OctopusDeploy/<package> -f permission=admin
   gh api --method DELETE orgs/OctopusDeploy/teams/team-devex-admin/repos/OctopusDeploy/<package>
   gh api --method PUT orgs/OctopusDeploy/teams/<team>/repos/OctopusDeploy/<package> -f permission=pull
   gh api repos/OctopusDeploy/<package>/collaborators/team-github-bot/permission --jq .permission
   ```

2. Delete every Actions secret and variable, including `RENOVATE_GITHUB_TOKEN`, Dependabot and Codespaces secrets, and any environment, which takes its secrets with it.

   ```bash
   gh secret list --repo OctopusDeploy/<package>
   gh secret list --app dependabot --repo OctopusDeploy/<package>
   gh secret list --app codespaces --repo OctopusDeploy/<package>
   gh variable list --repo OctopusDeploy/<package>
   gh api repos/OctopusDeploy/<package>/environments --jq '.environments[].name'
   gh secret delete <name> [--app dependabot|codespaces] --repo OctopusDeploy/<package>
   gh variable delete <name> --repo OctopusDeploy/<package>
   gh api --method DELETE repos/OctopusDeploy/<package>/environments/<name>
   ```

3. Check for deploy keys and webhooks, and remove them. Check **Settings → Integrations → GitHub Apps** for Apps other than `Actions Distribution`. Remove an App installed on selected repositories from this one, and ask SecOps about one installed on every repository.

   ```bash
   gh api repos/OctopusDeploy/<package>/keys --jq '.[] | "\(.id) \(.title)"'
   gh api repos/OctopusDeploy/<package>/hooks --jq '.[] | "\(.id) \(.config.url)"'
   ```

4. Turn off **Allow auto-merge** and **Allow updating pull request branches**. The rulesets are what stop merges.
5. Turn off Dependabot version and security updates and the CodeQL default setup, and dismiss any open alerts. Leave secret scanning and push protection on.
6. Tidy what's left, which is cosmetic:
   - Turn off Wiki, Projects, Discussions and Sponsorships. Step 15 turns off Issues.
   - Make sure Pages is off and **Template repository** is unticked.
   - Untick Deployments and Packages in the home page sidebar. Keep Releases.
   - Set the description to `Distribution repository for <action>. Source, issues and pull requests: OctopusDeploy/github-actions`. Keep the Marketplace link as the website.

Don't archive the repository: that would stop the App pushing releases. Actions caches need nothing: GitHub deletes caches unused for 7 days, and with Actions disabled nothing uses them.
