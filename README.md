# github-actions

Source monorepo for Octopus Deploy's GitHub Actions

## Development

Requires Node.js 24 (`.nvmrc`). Run `npm install` at the root. It installs every package's dependencies, and the shared devDependencies are hoisted to the root.

| Script                               | Does                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `npm run all`                        | Format check, typecheck, lint, test and build, for the root and packages |
| `npm run all:fix`                    | Formats and fixes lint issues                                            |
| `npm run build`                      | Bundles each package's `dist/index.js`                                   |
| `npm run typecheck`                  | Typechecks with `tsc --noEmit`                                           |
| `npm run lint:check`, `lint:fix`     | Runs ESLint                                                              |
| `npm run format:check`, `format:fix` | Runs Prettier                                                            |
| `npm run test`                       | Runs the root scripts' tests, then Vitest                                |

`build`, `typecheck` and `test` run the same script in every package that defines it (`--workspaces --if-present`). To run one in a single package, use `npm run <script> -w <package>`. ESLint and Prettier have one config each, so the lint and format scripts run once over the whole repository. To check one package, use `npx eslint packages/<package>` or `npx prettier --check packages/<package>`.

### Package scripts

Shared config lives at the root: `tsconfig.base.json`, `eslint.config.mjs`, `.prettierrc` and `vitest.shared.ts`. A package extends it and defines these scripts:

```json
{
  "type": "commonjs",
  "scripts": {
    "build": "esbuild src/index.ts --bundle --platform=node --target=node24 --format=cjs --outfile=dist/index.js",
    "typecheck": "tsc --noEmit",
    "test": "vitest run"
  }
}
```

- `tsconfig.json` extends `../../tsconfig.base.json`.
- `vitest.config.mts` merges `../../vitest.shared.ts`. It is `.mts` because the package is CommonJS.
- Code bundled into `dist/` may only import the package's own `dependencies`. ESLint reports an import of a package that is only installed at the root, a phantom dependency. Tests and config files may use the root devDependencies.

## CI

`.github/workflows/test.yml` runs on every PR, on push to `main`, nightly at 5am Brisbane time (19:00 UTC) and on demand. Its `all-checks-passed` job, which reports the `All checks passed` check, is the only required check from this workflow, so adding a package never means changing the branch rules. Branch protection requires the check by that name, not by the job ID.

| Job                 | Does                                                                                                                          |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `static`            | Format, typecheck, lint, unit tests and build for every package, then fails if `dist/` or the generated smoke tests are stale |
| `changes`           | Runs `scripts/affected-packages.mjs` to pick the packages to test                                                             |
| `local-tests`       | One job per affected package whose tests don't need an Octopus Server                                                         |
| `server-tests`      | One job per affected package whose tests do, with SQL Server and Octopus Server containers                                    |
| `all-checks-passed` | Passes if the others passed or were skipped. Fails if a fork PR changes a package whose tests need a server                   |

A package is affected if anything under `packages/<name>/` changed. Every package is affected if anything outside `packages/` changed (except `.release-please-manifest.json`) or a shared package changed. Only PRs are limited to the affected packages: pushes to `main`, the nightly run and manual runs test every package.

A package whose tests need a server declares it in its `package.json`, and can define these scripts for the matrix jobs:

```json
{
  "octopusTest": { "server": true },
  "scripts": {
    "setup-fixtures": "…",
    "test:integration": "…",
    "teardown-fixtures": "…"
  }
}
```

- `setup-fixtures` creates the package's Space and fixtures and writes their IDs to `$GITHUB_OUTPUT`. `test:integration` and `teardown-fixtures` get them as JSON in `OCTOPUS_TEST_FIXTURES`.
- The server is at `OCTOPUS_TEST_URL`, with the admin API key in `OCTOPUS_TEST_API_KEY`.
- The server image tag comes from the `OCTOPUS_SERVER_TAG` repository variable, `latest` by default.
- SQL Server and Octopus Server run as service containers. They need the `DB_IMAGE_SA_PASSWORD`, `OD_IMAGE_ADMIN_API_KEY` and `OCTOPUS_SERVER_BASE64_LICENSE` secrets, the same names as in the old repositories.

### Workflow tests and smoke tests

A package's workflow test is a composite action, `packages/<package>/workflow-test/action.yml`, whose steps run the package as built in this checkout with `uses: ./packages/<package>`. `local-tests` and `server-tests` run it after the integration tests, even if they failed. It gets the fixtures as JSON in its `fixtures` input, which it must declare even if it doesn't use them, and the server's URL and API key in the same environment variables as the integration tests:

```yaml
name: Workflow test
description: Runs await-task-action against the fixtures
inputs:
  fixtures:
    description: The fixtures from setup-fixtures, as JSON
    required: true
runs:
  using: composite
  steps:
    - uses: ./packages/await-task-action
      env:
        OCTOPUS_URL: ${{ env.OCTOPUS_TEST_URL }}
        OCTOPUS_API_KEY: ${{ env.OCTOPUS_TEST_API_KEY }}
      with:
        server_task_id: ${{ fromJSON(inputs.fixtures).server_task_id }}
```

`npm run smoke-tests:generate` (`scripts/generate-smoke-tests.mjs`) writes its smoke test, `packages/<package>/smoke-test/action.yml`. It's a copy with each `uses: ./packages/<package>` rewritten to `uses: OctopusDeploy/<package>@v<major>`, what consumers run, for the major in the package's `package.json`. Commit the generated files: the `static` job fails if `npm run smoke-tests:check` finds them out of date.

- Put `uses: ./packages/<package>` on its own line, with nothing after it. The generator stops on a line it can't rewrite, and on a workflow test that never uses the package.
- Each rewritten line ends with `# x-release-please-major`, and `smoke-test/action.yml` must be in the package's `extra-files`, so a release PR that bumps the major updates it. `scripts/release-please-config.test.mjs` fails if it's missing.
- Another of our Actions, such as `uses: ./packages/install-octopus-cli-action`, stays a local path, so a smoke test only checks the one published Action.
- `uses:` can't be an expression, so the workflows can't name a package's test from their matrix. They call a dispatcher instead, which the generator also writes, with a step for each package: `.github/actions/workflow-test` and `.github/actions/smoke-test`.
- A package can have no workflow test yet, as a missing test level. `local-tests` and `server-tests` skip it with a notice, and its smoke test after a distribution tests nothing and warns.

`.github/workflows/smoke-test.yml` runs the smoke tests, with the same Octopus Server and fixtures as `server-tests` for a package that needs one. `distribute-release.yml` calls it after each distribution. It also runs nightly at 6am Brisbane time (20:00 UTC) for every package, and on demand for one package or all of them. Smoke tests only cover each package's current major, so after a backport to an older major it tests nothing and warns.

## Releases

`.github/workflows/release-please.yml` runs [Release Please](https://github.com/googleapis/release-please) on every push to `main`, in manifest mode. `release-please-config.json` lists the packages and `.release-please-manifest.json` holds each one's current version.

- Each package gets its own release PR, so one Action's release doesn't wait for another's. Tags are `<package>-vX.Y.Z`, the format `import-package.sh` gives the imported tags, so Release Please finds each package's last release.
- Only Action packages are listed. A shared package such as `test-fixtures` is never released. `convert-package.sh` registers a package when it converts it, and `scripts/release-please-config.test.mjs` fails if an Action is missing or anything else is listed.
- Each package's `README.md` is in its `extra-files`, and each of its own `uses: OctopusDeploy/<package>@vN` lines ends with `# x-release-please-major`. Release Please updates the major on those lines in the release PR. The comment has to be on the line itself: a block annotation would change every number in it. It can't go on any other line, such as `@v4.0.8` or another Action's `uses:`, because Release Please would change the wrong number, and the test fails if it does.
- The workflow uses the `RELEASE_PLEASE_GITHUB_TOKEN` secret rather than `GITHUB_TOKEN`, because GitHub doesn't start workflows for PRs and releases that `GITHUB_TOKEN` creates. Release PRs need `test.yml` to pass like any other PR.
- A release PR's title comes from Release Please, `chore(main): release <package> X.Y.Z`. The version bump comes from the Conventional Commit titles of the PRs merged since the last release that change files under `packages/<package>/`.
- It doesn't use the `node-workspace` plugin. A release PR bumps the version in the package's `package.json` but not in the root `package-lock.json`. `npm ci` accepts that, and the next `npm install` updates the lockfile. By default the plugin merges every package's release PR into one. Even without that, its lockfile change would make every package affected, so each release PR would test all of them.

### Distribution

`.github/workflows/distribute-release.yml` publishes each release to its distribution repository, `OctopusDeploy/<package>`, which is what `uses: OctopusDeploy/<package>@vN` runs. It starts when a release is published, or by hand with a monorepo release tag, such as `await-task-action-v4.1.0`.

- It commits exactly `action.yml`, `README.md`, `CHANGELOG.md`, `LICENSE` and `dist/` as `Release vX.Y.Z`, without the README's `# x-release-please-major` comments. The commit goes on the default branch if it's the repository's highest release. A backport follows the release before it, and is only reachable from its tags. A backport onto a release from before the monorepo fails before pushing anything: that release still has the old `.github/workflows/`, which the App can't delete. None of the old repositories has ever shipped a backport.
- It creates `vX.Y.Z`, and moves `vX.Y` and `vX` only if this release is the highest in their line, so a backport never pulls a floating tag backwards and other majors are never touched. The branch and tags change in one atomic push.
- It creates a full GitHub release with the monorepo release's notes, marked latest only if it's the highest version, then calls `smoke-test.yml` for the package's major.
- It pushes with a token from the distribution GitHub App (`ACTIONS_DISTRIBUTION_APP_CLIENT_ID` and `ACTIONS_DISTRIBUTION_APP_PRIVATE_KEY`), limited to that repository's contents. It can't change workflow files, so the old `.github/workflows/` must be removed from the default branch with a PR before the first release. If it's still there, the run fails before pushing anything.
- Only reviewed code can be distributed. The release tag must be on `main`, and a manual run must start from `main`. The scripts always come from the workflow's own commit, not from the release.
- The `distribute` job runs in the `Distribution` environment, which only `main` and tags matching `*-v*` can use. `ACTIONS_DISTRIBUTION_APP_PRIVATE_KEY` is a secret of that environment, so a workflow changed on another branch can't read it.
- The `Block tag creation` ruleset stops anyone creating, moving or deleting a tag in this repository, except `team-github-bot`, the account Release Please creates releases as. So every release tag is one Release Please made on `main`.
- Running it again for the same release changes nothing, or finishes what an earlier run didn't. It fails if `vX.Y.Z` already exists with other files: release a new version instead.
- One run at a time per distribution repository. If a third release for the same repository is waiting, it replaces the second, and the second has to be run again by hand.

## Dependencies

[Renovate](https://docs.renovatebot.com/) runs nightly at 3am Brisbane time, and on demand, through `.github/workflows/renovate.yml`. That and `.github/workflows/renovate-approve.yml` only call the team's shared workflows in [`OctopusDeploy/team-bmbb-renovate-config`](https://github.com/OctopusDeploy/team-bmbb-renovate-config), which also holds the dependency policy: the 2-day minimum release age, grouping and which updates auto-merge. Change the policy there, not here.

- `renovate-config.js` extends the shared `github-action.json5` preset. Anything only this repository needs goes in `renovate-config.js`.
- To see what Renovate would do without it creating branches or PRs, run the `Renovate` workflow by hand with **Dry run** ticked. Its log lists the updates it found. Only one Renovate run works at a time: one started during another waits for it.
- Renovate doesn't update the Node.js version (`.nvmrc`, the `--target=node24` in each package's `build` script and `runs: using:` in each `action.yml`), and skips `@types/node` majors. Move a Node.js major by hand, with `@types/node`, in one PR.
- Renovate updates a dependency in every `package.json` that uses it in one PR. Updates to a package's `dependencies` are `fix(deps):`, so Release Please then opens a release PR for each package it changed. Root devDependency and workflow updates are `chore(deps):` and don't release anything.
- After each npm update, Renovate runs `npm ci --ignore-scripts && npm run build` in the PR. The root `build` script builds every package, so the PR commits every changed `dist/index.js` and passes the `static` job's `dist/` check. Presets can't allow commands, so `allowedCommands` in `renovate-config.js` allows exactly that command. If the preset's command changes, update `allowedCommands` to match, or Renovate PRs fail.
- Renovate runs as `team-github-bot` with the `RENOVATE_GITHUB_TOKEN` secret. `renovate-approve.yml` approves the PRs Renovate opted in to auto-merge, and withdraws the approval if anyone else pushes. Set the `RENOVATE_AUTOMERGE_PAUSED` organisation variable to `true` to stop new approvals, as described in the shared repository's README.
