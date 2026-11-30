import { createCloudBackend } from '../src/server/backend';
import { loadConfig } from '../src/server/config';
import { WorkspaceService } from '../src/server/service';

const config = loadConfig();
if (config.mode !== 'cloud' || config.problems.length) {
  throw new Error(`Cloud seed requires valid Cloud Mode configuration. ${config.problems.join(' ')}`);
}
const { store, objects } = createCloudBackend(config);
if (!(await objects.bucketExists())) throw new Error(`Configured bucket ${config.bucket} does not exist or is not accessible.`);
const service = new WorkspaceService(store, objects, config);
await service.seedDemo({ displayName: 'Sky Vault seed utility' });
console.info(`Semester 5 sample records and demonstration documents were written to the configured ${config.cloudProvider} cloud backend.`);
