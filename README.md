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

`.github/workflows/test.yml` runs on every PR, on push to `main`, nightly at 5am Brisbane time (19:00 UTC) and on demand. Its `all-checks-passed` job is the only required check from this workflow, so adding a package never means changing the branch rules.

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

## Releases

`.github/workflows/release-please.yml` runs [Release Please](https://github.com/googleapis/release-please) on every push to `main`, in manifest mode. `release-please-config.json` lists the packages and `.release-please-manifest.json` holds each one's current version.

- Each package gets its own release PR, so one Action's release doesn't wait for another's. The exception is a merged release PR with no GitHub release yet: until it has one, Release Please doesn't open or update any release PR. The same run normally creates the release, so this only lasts if that fails, and the run's log says `There are untagged, merged release PRs outstanding - aborting`. Tags are `<package>-vX.Y.Z`, the format `import-package.sh` gives the imported tags, so Release Please finds each package's last release.
- Only Action packages are listed. A shared package such as `test-fixtures` is never released. `convert-package.sh` registers a package when it converts it, and `scripts/release-please-config.test.mjs` fails if an Action is missing or anything else is listed.
- Each package's `README.md` is in its `extra-files`, and each of its own `uses: OctopusDeploy/<package>@vN` lines ends with `# x-release-please-major`. Release Please updates the major on those lines in the release PR. The comment has to be on the line itself: a block annotation would change every number in it. It can't go on any other line, such as `@v4.0.8` or another Action's `uses:`, because Release Please would change the wrong number, and the test fails if it does.
- The workflow uses the `RELEASE_PLEASE_GITHUB_TOKEN` secret rather than `GITHUB_TOKEN`, because GitHub doesn't start workflows for PRs and releases that `GITHUB_TOKEN` creates. Release PRs need `test.yml` to pass like any other PR.
- A release PR's title comes from Release Please, `chore(main): release <package> X.Y.Z`. The version bump comes from the Conventional Commit titles of the PRs merged since the last release that change files under `packages/<package>/`.
- It doesn't use the `node-workspace` plugin. A release PR bumps the version in the package's `package.json` but not in the root `package-lock.json`. `npm ci` accepts that, and the next `npm install` updates the lockfile. By default the plugin merges every package's release PR into one. Even without that, its lockfile change would make every package affected, so each release PR would test all of them.

### Releasing many Actions at once

Every release PR changes `.release-please-manifest.json`, so merging one makes the others stale. Release Please rebuilds and force-pushes them on its next run. Then `test.yml` has to pass again on each one, and if the branch rules dismiss stale approvals, each one needs approving again. Use `scripts/release-all.mjs` when several release PRs are open and you want to release them together. It merges the open release PRs one at a time, in package order. Before each merge it waits for Release Please to finish on `main` and for `all-checks-passed` to pass on the PR's current head. It stops on a failed check, a merge conflict or a timeout.

```sh
node scripts/release-all.mjs --dry-run                # list the release PRs and what it would do
node scripts/release-all.mjs                          # approve and merge them all, after asking
node scripts/release-all.mjs login await-task-action  # only these packages
```

It approves each PR as you. That works around dismissed approvals for release PRs only, because a rebuilt release PR carries no new code: just a version bump, changelog and manifest line regenerated from `main`. Don't use it for any other PR. GitHub doesn't let you approve your own PR, so it stops if you opened a release PR, which happens if the Release Please token is your own.

Before relying on it, check on two release PRs whether GitHub actually dismisses the approval when the force-push leaves the diff unchanged. If it doesn't, `gh pr merge --auto` on each release PR is enough.
