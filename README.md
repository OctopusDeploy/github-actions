# github-actions

<img alt="" src="assets/github-actions-octopus.png" />

The source for Octopus Deploy's GitHub Actions. We're moving the Actions in one at a time: once an Action has moved, its source, issues and pull requests are here instead of in its own repository.

You don't use this repository in a workflow. Each Action is published to its own repository, `OctopusDeploy/<action>`, and you use it from there as before:

```yaml
- uses: OctopusDeploy/create-release-action@v4
```

## Actions

| Action                                                                                                    | Does                                                      | Source                                                                               |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [`login`](https://github.com/OctopusDeploy/login)                                                         | Logs in to your Octopus Server                            | [Own repository](https://github.com/OctopusDeploy/login)                             |
| [`install-octopus-cli-action`](https://github.com/OctopusDeploy/install-octopus-cli-action)               | Installs the Octopus CLI                                  | [Own repository](https://github.com/OctopusDeploy/install-octopus-cli-action)        |
| [`create-release-action`](https://github.com/OctopusDeploy/create-release-action)                         | Creates a release                                         | [Own repository](https://github.com/OctopusDeploy/create-release-action)             |
| [`deploy-release-action`](https://github.com/OctopusDeploy/deploy-release-action)                         | Deploys a release                                         | [Own repository](https://github.com/OctopusDeploy/deploy-release-action)             |
| [`deploy-release-tenanted-action`](https://github.com/OctopusDeploy/deploy-release-tenanted-action)       | Deploys a release to tenants                              | [Own repository](https://github.com/OctopusDeploy/deploy-release-tenanted-action)    |
| [`run-runbook-action`](https://github.com/OctopusDeploy/run-runbook-action)                               | Runs a runbook                                            | [Own repository](https://github.com/OctopusDeploy/run-runbook-action)                |
| [`await-task-action`](https://github.com/OctopusDeploy/await-task-action)                                 | Waits for a server task, such as a deployment, to finish  | [`packages/await-task-action`](packages/await-task-action)                           |
| [`push-package-action`](https://github.com/OctopusDeploy/push-package-action)                             | Pushes packages to the built-in repository                | [Own repository](https://github.com/OctopusDeploy/push-package-action)               |
| [`push-build-information-action`](https://github.com/OctopusDeploy/push-build-information-action)         | Pushes build information for a package                    | [Own repository](https://github.com/OctopusDeploy/push-build-information-action)     |
| [`create-zip-package-action`](https://github.com/OctopusDeploy/create-zip-package-action)                 | Creates a Zip package                                     | [Own repository](https://github.com/OctopusDeploy/create-zip-package-action)         |
| [`create-nuget-package-action`](https://github.com/OctopusDeploy/create-nuget-package-action)             | Creates a NuGet package                                   | [Own repository](https://github.com/OctopusDeploy/create-nuget-package-action)       |
| [`create-ephemeral-environment`](https://github.com/OctopusDeploy/create-ephemeral-environment)           | Creates an ephemeral environment                          | [Own repository](https://github.com/OctopusDeploy/create-ephemeral-environment)      |
| [`deprovision-ephemeral-environment`](https://github.com/OctopusDeploy/deprovision-ephemeral-environment) | Deprovisions an ephemeral environment across all projects | [Own repository](https://github.com/OctopusDeploy/deprovision-ephemeral-environment) |

Source says where each Action's code is: `packages/<action>` once it has moved in, and its own repository until then. Raise issues and pull requests there. Each Action's README has the inputs, outputs and examples.

## How it fits together

- Each Action is an npm workspace package in `packages/<action>`, named after the repository it's published to. Tooling, config and workflows are shared at the root.
- Every pull request runs the unit, integration and workflow tests of the Actions it changes. Integration tests run against a real Octopus Server in a container.
- [Release Please](https://github.com/googleapis/release-please) opens a release pull request for each Action that has changed. Merging it creates the release.
- Each release is copied to the Action's own repository and tagged `vX.Y.Z`, with `vX.Y` and `vX` moved to it. Those repositories hold only the files needed to run the Action and accept no changes of their own.
- A smoke test then runs each released Action as you would, with `uses: OctopusDeploy/<action>@vN`.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) to set up, build and test the Actions, and to open a pull request. [MAINTAINING.md](MAINTAINING.md) is for the Octopus team: releases, distribution, fork pull requests, dependency updates and moving an Action in.

## License

[Apache 2.0](LICENSE)
