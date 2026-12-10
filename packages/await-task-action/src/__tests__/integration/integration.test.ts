import { waitForTask } from '../../api-wrapper';
import {
  Client,
  type ClientConfiguration,
  type CreateDeploymentUntenantedCommandV1,
  type CreateReleaseCommandV1,
  DeploymentRepository,
  type Logger,
  ReleaseRepository,
  SpaceRepository,
  TaskState,
} from '@octopusdeploy/api-client';
import { CaptureOutput } from '../test-helpers';
import type { InputParameters } from '../../input-parameters';

// Needs an Octopus Server at OCTOPUS_TEST_URL, and the fixtures from
// `npm run setup-fixtures` in OCTOPUS_TEST_FIXTURES. CI sets up both.

interface Fixtures {
  space: string;
  environment: string;
  integration_project: string;
}

const apiClientConfig: ClientConfiguration = {
  userAgentApp: 'Test',
  apiKey: process.env.OCTOPUS_TEST_API_KEY || 'API-XXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  instanceURL: process.env.OCTOPUS_TEST_URL || 'http://localhost:8050',
};

const fixtures = JSON.parse(process.env.OCTOPUS_TEST_FIXTURES || '{}') as Partial<Fixtures>;

async function createReleaseForTest(client: Client, space: string, project: string): Promise<string> {
  client.info('Creating a release in Octopus Deploy...');

  const command: CreateReleaseCommandV1 = { spaceName: space, ProjectName: project };
  const allocatedReleaseNumber = await new ReleaseRepository(client, space).create(command);

  client.info(`Release ${allocatedReleaseNumber.ReleaseVersion} created successfully!`);
  return allocatedReleaseNumber.ReleaseVersion;
}

async function deployReleaseForTest(
  client: Client,
  space: string,
  project: string,
  environment: string,
  releaseNumber: string,
): Promise<string> {
  client.info('Deploying release in Octopus Deploy...');

  const command: CreateDeploymentUntenantedCommandV1 = {
    spaceName: space,
    ProjectName: project,
    ReleaseVersion: releaseNumber,
    EnvironmentNames: [environment],
  };
  const serverTasks = await new DeploymentRepository(client, space).create(command);

  client.info(`Deployment for ${releaseNumber} created successfully!`);
  return serverTasks.DeploymentServerTasks[0].ServerTaskId;
}

describe('integration tests', () => {
  vi.setConfig({ testTimeout: 100000 });

  let space: string;
  let environment: string;
  let project: string;

  beforeAll(() => {
    if (!fixtures.space || !fixtures.environment || !fixtures.integration_project) {
      throw new Error(
        'OCTOPUS_TEST_FIXTURES needs space, environment and integration_project. Run npm run setup-fixtures.',
      );
    }
    space = fixtures.space;
    environment = fixtures.environment;
    project = fixtures.integration_project;
  });

  test('can wait for a deployment', async () => {
    const output = new CaptureOutput();

    const logger: Logger = {
      debug: (message) => output.debug(message),
      info: (message) => output.info(message),
      warn: (message) => output.warn(message),
      error: (message, err) => {
        if (err !== undefined) {
          output.error(err.message);
        } else {
          output.error(message);
        }
      },
    };

    const client = await Client.create({ ...apiClientConfig, logging: logger });

    const releaseNumber = await createReleaseForTest(client, space, project);
    const serverTaskId = await deployReleaseForTest(client, space, project, environment, releaseNumber);

    const parameters: InputParameters = {
      server: apiClientConfig.instanceURL,
      apiKey: apiClientConfig.apiKey,
      space,
      serverTaskId,
      pollingInterval: 10,
      timeout: 600,
      hideProgress: false,
      cancelOnTimeout: false,
    };
    const result = await waitForTask(client, parameters);

    const spaceId = (await new SpaceRepository(client).list({ partialName: space })).Items.find(
      (s) => s.Name === space,
    )?.Id;

    expect(result).toBe(TaskState.Success);
    expect(output.getAllMessages()).toContain(
      `[INFO] 🐙 waiting for task ${parameters.server}/app#/${spaceId}/tasks/${serverTaskId} in Octopus Deploy...`,
    );
  });
});
