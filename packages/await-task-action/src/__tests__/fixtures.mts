// Sets up and tears down the fixtures for the integration and workflow tests.
//
//   node src/__tests__/fixtures.mts setup     (npm run setup-fixtures)
//   node src/__tests__/fixtures.mts teardown  (npm run teardown-fixtures)
//
// setup creates a Space of the package's own with a Dev environment and two
// projects, each with a one-step deployment process that runs on the server.
// The integration test deploys its project itself. For the workflow and smoke
// tests, setup deploys the other project and hands over the deployment's server
// task, which the Action then waits for. It writes the names and the task ID to
// $GITHUB_OUTPUT, or prints them as JSON outside Actions. teardown reads them
// from OCTOPUS_TEST_FIXTURES and deletes the Space, which deletes everything in
// it.
//
// It's .mts because the package is CommonJS, and Node runs it without a build.

import { appendFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
  Client,
  type ClientConfiguration,
  DeploymentProcessRepository,
  DeploymentRepository,
  EnvironmentRepository,
  LifecycleRepository,
  PackageRequirement,
  ProjectGroupRepository,
  ProjectRepository,
  ReleaseRepository,
  RunCondition,
  RunConditionForAction,
  SpaceRepository,
  StartTrigger,
} from '@octopusdeploy/api-client';

interface Fixtures {
  space: string;
  environment: string;
  integration_project: string;
  workflow_project: string;
  workflow_task_id: string;
}

// Every Octopus Server has this team, and a Space needs a manager.
const ADMINISTRATORS_TEAM = 'teams-administrators';
const ENVIRONMENT = 'Dev';

function clientConfig(): ClientConfiguration {
  const instanceURL = process.env.OCTOPUS_TEST_URL;
  const apiKey = process.env.OCTOPUS_TEST_API_KEY;
  if (!instanceURL || !apiKey) {
    throw new Error('Set OCTOPUS_TEST_URL and OCTOPUS_TEST_API_KEY.');
  }
  return { userAgentApp: 'await-task-action-fixtures', instanceURL, apiKey };
}

// A new Space's lifecycle has no phases. Give it one with the environment, as
// the old integration test did, so a release can be deployed there.
async function prepareLifecycle(client: Client, space: string, environmentId: string): Promise<string> {
  const lifecycles = new LifecycleRepository(client, space);
  const lifecycle = (await lifecycles.list({ take: 1 })).Items[0];
  if (!lifecycle) throw new Error(`Space ${space} has no lifecycle.`);
  if (lifecycle.Phases.length === 0) {
    lifecycle.Phases.push({
      Id: 'test',
      Name: 'Testing',
      OptionalDeploymentTargets: [environmentId],
      AutomaticDeploymentTargets: [],
      MinimumEnvironmentsBeforePromotion: 1,
      IsOptionalPhase: false,
    });
    await lifecycles.modify(lifecycle);
  }
  return lifecycle.Id;
}

async function createProject(client: Client, space: string, name: string, lifecycleId: string): Promise<void> {
  const projectGroup = (await new ProjectGroupRepository(client, space).list({ take: 1 })).Items[0];
  if (!projectGroup) throw new Error(`Space ${space} has no project group.`);

  const project = await new ProjectRepository(client, space).create({
    Name: name,
    LifecycleId: lifecycleId,
    ProjectGroupId: projectGroup.Id,
  });

  // The step runs on the server, so a deployment needs no deployment targets.
  const processes = new DeploymentProcessRepository(client, space);
  const process = await processes.get(project);
  process.Steps = [
    {
      Condition: RunCondition.Success,
      PackageRequirement: PackageRequirement.LetOctopusDecide,
      StartTrigger: StartTrigger.StartAfterPrevious,
      Id: '',
      Name: 'Say hello',
      Properties: {},
      Actions: [
        {
          Id: '',
          Name: 'Run a Script',
          ActionType: 'Octopus.Script',
          Notes: null,
          IsDisabled: false,
          CanBeUsedForProjectVersioning: false,
          IsRequired: false,
          WorkerPoolId: null,
          Container: { Image: null, FeedId: null },
          WorkerPoolVariable: '',
          Environments: [],
          ExcludedEnvironments: [],
          Channels: [],
          TenantTags: [],
          Packages: [],
          Condition: RunConditionForAction.Success,
          Properties: {
            'Octopus.Action.RunOnServer': 'true',
            'Octopus.Action.Script.ScriptSource': 'Inline',
            'Octopus.Action.Script.Syntax': 'Bash',
            'Octopus.Action.Script.ScriptBody': "echo 'hello'",
          },
        },
      ],
    },
  ];
  await processes.update(project, process);
}

// Creates the project's first release, deploys it, and returns the server task.
async function deploy(client: Client, space: string, project: string): Promise<string> {
  const release = await new ReleaseRepository(client, space).create({ spaceName: space, ProjectName: project });
  const deployment = await new DeploymentRepository(client, space).create({
    spaceName: space,
    ProjectName: project,
    ReleaseVersion: release.ReleaseVersion,
    EnvironmentNames: [ENVIRONMENT],
  });
  const taskId = deployment.DeploymentServerTasks[0]?.ServerTaskId;
  if (!taskId) throw new Error(`Deploying ${project} ${release.ReleaseVersion} gave no server task.`);
  return taskId;
}

async function setup(): Promise<void> {
  const client = await Client.create(clientConfig());
  const id = randomBytes(4).toString('hex');
  const space = `att-test-${id}`;

  await new SpaceRepository(client).create({
    Name: space,
    Description: 'await-task-action test fixtures. teardown-fixtures deletes it.',
    IsDefault: false,
    SpaceManagersTeams: [ADMINISTRATORS_TEAM],
    SpaceManagersTeamMembers: [],
  });
  const environment = await new EnvironmentRepository(client, space).create({ Name: ENVIRONMENT });
  const lifecycleId = await prepareLifecycle(client, space, environment.Id);

  const integrationProject = `integration-${id}`;
  const workflowProject = `workflow-${id}`;
  await createProject(client, space, integrationProject, lifecycleId);
  await createProject(client, space, workflowProject, lifecycleId);

  const fixtures: Fixtures = {
    space,
    environment: ENVIRONMENT,
    integration_project: integrationProject,
    workflow_project: workflowProject,
    workflow_task_id: await deploy(client, space, workflowProject),
  };

  const output = process.env.GITHUB_OUTPUT;
  if (output) {
    appendFileSync(
      output,
      Object.entries(fixtures)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(''),
    );
  }
  console.log(JSON.stringify(fixtures));
}

async function teardown(): Promise<void> {
  const fixtures = JSON.parse(process.env.OCTOPUS_TEST_FIXTURES || '{}') as Partial<Fixtures>;
  if (!fixtures.space) {
    console.log('No Space in OCTOPUS_TEST_FIXTURES, so nothing to tear down.');
    return;
  }
  const client = await Client.create(clientConfig());
  const spaces = new SpaceRepository(client);
  const space = (await spaces.list({ partialName: fixtures.space })).Items.find((s) => s.Name === fixtures.space);
  if (!space) {
    console.log(`Space ${fixtures.space} is already gone.`);
    return;
  }
  // Octopus only deletes a Space whose task queue is stopped.
  await spaces.modify({ ...space, TaskQueueStopped: true });
  await spaces.del(space);
  console.log(`Deleted Space ${fixtures.space}.`);
}

const command = process.argv[2];
if (command === 'setup') await setup();
else if (command === 'teardown') await teardown();
else throw new Error(`Usage: node fixtures.mts setup|teardown, got: ${command}`);
