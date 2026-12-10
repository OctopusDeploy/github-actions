# await-task-action: what the conversion left

Written by `scripts/convert-package.sh`. Do each item, then delete this file before the PR merges.

## Tests

- [ ] Move the fixtures the integration tests create into a `setup-fixtures` script, with a `teardown-fixtures` script that deletes the Space, using `packages/test-fixtures` where it fits. Check these files: `src/__tests__/integration/cleanup-helper.ts`, `src/__tests__/integration/integration.test.ts`.
- [ ] Check `octopusTest.server`: the conversion set it to `true`, because src/**tests**/integration/integration.test.ts uses `OCTOPUS_TEST_URL`.
- [ ] Port the workflow test in the old repository's `.github/workflows/test.yml` (2 step(s) with `uses: ./`) to `packages/await-task-action/workflow-test/action.yml`: a composite action that declares a `fixtures` input, with each `uses: ./packages/await-task-action` on its own line.
- [ ] Run `npm run smoke-tests:generate`, and commit `packages/await-task-action/smoke-test/action.yml` and the `.github/actions/` dispatchers it updates.
- [ ] Add `smoke-test/action.yml` to `packages/await-task-action`'s `extra-files` in `release-please-config.json`, so a release that bumps the major updates it.
- [ ] Raise or update the Linear ticket for the missing test levels (step 17).

## README

- [ ] Add the banner at the top: source, issues and PRs live in [`OctopusDeploy/github-actions`](https://github.com/OctopusDeploy/github-actions).
- [ ] In the root `README.md`, change this Action's Source to a link to `packages/await-task-action`.

## Dependencies

- [ ] The old `package.json` had `overrides`: `{"brace-expansion":"^5.0.12"}`. npm only reads them from the root `package.json`, so decide whether the root needs them.
- [ ] Remove what Knip found that step 2 left behind, if anything.

## Finish

- [ ] `npm run all` passes.
- [ ] Give the PR a `feat:` title, which drives the minor release.
- [ ] Delete this file.
