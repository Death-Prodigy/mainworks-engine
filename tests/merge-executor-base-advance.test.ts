import { after, test } from 'node:test';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { patchEnv } from './helpers/env.js';
import { runRefusedIntentRecoveryTest } from './helpers/merge-executor-fixture.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
const restoreVersionEnv = patchEnv({ GRAPHYARD_VERSION: 'unreleased 000000000000' });
after(() => restoreVersionEnv());

test('integration:refused-intent-base-advance — restart delivers the original proven push after later main and its observation advance', () => runRefusedIntentRecoveryTest(true));
