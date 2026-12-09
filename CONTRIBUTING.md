# Contributing

Thanks for helping. This guide covers raising an issue, setting up, building and testing the Actions, and opening a pull request.

## Issues and pull requests

Raise issues and pull requests where the Action's source is. The Source column in the [Actions](README.md#actions) table says where: here once the Action has moved in, and its own repository, such as `OctopusDeploy/create-release-action`, until then. Once an Action has moved, its own repository only receives releases from here, so it doesn't accept either.

Here, we label each issue and pull request with the Actions it's about.

For a bug, include the Action and version, the workflow step with its inputs, the log, and your Octopus Server version. Never include an API key or other secret.

## Set up

Requires Node.js 24 (`.nvmrc`). Run `npm install` at the root. It installs every package's dependencies, and the shared devDependencies which are declared in the root `package.json`.

| Script                               | Does                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `npm run all`                        | Format check, typecheck, lint, test and build, for the root and packages |
| `npm run all:fix`                    | Formats and fixes lint issues                                            |
| `npm run build`                      | Bundles each package's `dist/index.js`                                   |
| `npm run typecheck`                  | Typechecks with `tsc --noEmit`                                           |
| `npm run lint:check`, `lint:fix`     | Runs ESLint                                                              |
| `npm run format:check`, `format:fix` | Runs Prettier                                                            |
| `npm run test`                       | Runs the root scripts' tests, then Vitest                                |
| `npm run smoke-tests:generate`       | Writes the smoke tests from the workflow tests                           |

`build`, `typecheck` and `test` run the same script in every package that defines it (`--workspaces --if-present`). To run one in a single package, use `npm run <script> -w <package>`. ESLint and Prettier have one config each, so the lint and format scripts run once over the whole repository. To check one package, use `npx eslint packages/<package>` or `npx prettier --check packages/<package>`.

## Packages

Each Action is a package in `packages/<package>`, named after the repository it's published to.

```text
packages/<package>/
├── action.yml          # runs dist/index.js on node24
├── README.md           # published with the Action
├── CHANGELOG.md        # written by Release Please
├── package.json
├── tsconfig.json
├── vitest.config.mts
├── src/
├── workflow-test/      # the workflow test, if the package has one
├── smoke-test/         # generated from workflow-test/
└── dist/index.js       # the bundle consumers run, committed
```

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
- Consumers run the committed `dist/index.js`, not the source. Run `npm run build` and commit `dist/` with your change. CI fails if it doesn't match the source.
- A breaking change to an Action's inputs, outputs or behaviour needs a `!` in the pull request title. See [Pull requests](#pull-requests).

## Tests

Each package has up to three levels of tests:

| Level       | What it is                                                                                           | Needs a server |
| ----------- | ---------------------------------------------------------------------------------------------------- | -------------- |
| Unit        | Vitest, no network, mocked API client                                                                | No             |
| Integration | Vitest against a real Octopus Server                                                                 | Yes            |
| Workflow    | A composite action that runs the package as built in this checkout, testing `action.yml` and `dist/` | Usually        |

`npm run test` runs the unit tests. Integration and workflow tests run in CI, which starts the server and sets up the fixtures for them.

### Integration tests

A package whose tests need a server declares it in its `package.json`, and can define these scripts:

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
- Each package uses its own Space, and `teardown-fixtures` deletes it, so packages don't share state.

### Workflow tests

A package's workflow test is a composite action, `packages/<package>/workflow-test/action.yml`, whose steps run the package as built in this checkout with `uses: ./packages/<package>`. CI runs it after the integration tests, even if they failed. It gets the fixtures as JSON in its `fixtures` input, which it must declare even if it doesn't use them, and the server's URL and API key in the same environment variables as the integration tests:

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

- Put `uses: ./packages/<package>` on its own line, with nothing after it.
- Another of our Actions, such as `uses: ./packages/install-octopus-cli-action`, stays a local path.
- After changing a workflow test, run `npm run smoke-tests:generate` and commit what it writes. CI fails if the smoke tests are out of date.

### Smoke tests

`npm run smoke-tests:generate` (`scripts/generate-smoke-tests.mjs`) writes each package's smoke test, `packages/<package>/smoke-test/action.yml`. It's a copy of the workflow test with each `uses: ./packages/<package>` rewritten to `uses: OctopusDeploy/<package>@v<major>`, what consumers run, for the major in the package's `package.json`. Don't edit the generated files by hand.

- The generator stops on a `uses:` line it can't rewrite, and on a workflow test that never uses the package.
- Each rewritten line ends with `# x-release-please-major`, so a release that bumps the major updates it.
- Another of our Actions stays a local path, so a smoke test only checks the one published Action.
- `uses:` can't be an expression, so the workflows can't name a package's test from their matrix. They call a dispatcher instead, which the generator also writes, with a step for each package: `.github/actions/workflow-test` and `.github/actions/smoke-test`.

## CI

`.github/workflows/test.yml` runs on every pull request. Its `All checks passed` check must pass before a pull request can merge, along with `Validate PR title` and `CodeQL`.

| Job                 | Does                                                                                                                          |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `static`            | Format, typecheck, lint, unit tests and build for every package, then fails if `dist/` or the generated smoke tests are stale |
| `changes`           | Runs `scripts/affected-packages.mjs` to pick the packages to test                                                             |
| `local-tests`       | One job per affected package whose tests don't need an Octopus Server                                                         |
| `server-tests`      | One job per affected package whose tests do, with SQL Server and Octopus Server containers                                    |
| `all-checks-passed` | Passes if the others passed or were skipped. Fails if a fork PR changes a package whose tests need a server                   |

A package is affected if anything under `packages/<package>/` changed. Every package is affected if anything outside `packages/` changed (except `.release-please-manifest.json`) or a shared package changed. Only pull requests are limited to the affected packages: pushes to `main`, the nightly run and manual runs test every package.

A package can have no workflow test yet, as a missing test level. `local-tests` and `server-tests` skip it with a notice.

### Pull requests from a fork

GitHub doesn't give secrets to a pull request from a fork, so it can't start an Octopus Server. A fork pull request runs `static` and `local-tests` only, and `All checks passed` fails if it changes a package whose tests need a server. That's expected: a maintainer reviews the change and runs the full tests for you. You don't need to do anything.

## Pull requests

- Keep a pull request to one change. Changing several Actions in one pull request is fine when it's the same change, such as a shared fix.
- The title must follow [Conventional Commits](https://www.conventionalcommits.org/), and `Validate PR title` checks it. Pull requests are squash merged, so the title becomes the commit message on `main`, and Release Please reads it to decide each Action's next version and to write its changelog.

  Examples:

  | Title                                       | Release                       |
  | ------------------------------------------- | ----------------------------- |
  | `fix: retry when the server returns a 503`  | Patch, such as 4.0.7 to 4.0.8 |
  | `feat: add a timeout input`                 | Minor, such as 4.0.7 to 4.1.0 |
  | `feat!: remove the deprecated input`        | Major, such as 4.0.7 to 5.0.0 |
  | `chore:`, `ci:`, `docs:`, `test:` and so on | No release                    |

  Only the Actions whose files under `packages/<package>/` changed are released. A pull request that changes a package's `dist/` needs a title that releases, such as `fix:`, because the change ships with the next release anyway. `Validate PR title` fails it otherwise. A major means every consumer has to change `@vN`, so only use one for a breaking change.

- Write the title for the changelog: what changed for someone using the Action.
- Someone on the Octopus team reviews every pull request.

## License

By contributing, you agree that your contributions are licensed under the [Apache 2.0 license](LICENSE).
