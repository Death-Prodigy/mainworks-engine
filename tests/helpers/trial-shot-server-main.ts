import { Store } from '../../src/store.js';
import { Engine } from '../../src/engine.js';
import { server } from '../../src/server.js';
import { gitRunnerFor } from '../../src/merge-writer/local-observation.js';
import { listen } from './http-server.js';

const store = new Store(process.argv[2]!);
const engine = new Engine(store, 120, 'owner/project');
engine.gitRunner = gitRunnerFor(process.argv[3]!);
engine.baseBranch = 'main';
const http = server(engine, [
  { id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
  { id: 'implementer', role: 'worker', token: 'test-worker-operator' },
  { id: 'graphyard-merge-writer', role: 'coordinator', token: 'test-merge-writer-operator' },
]);
const { url, close } = await listen(http);
process.send!({ url });
process.on('message', () => { void close().then(() => store.close()).finally(() => process.exit(0)); });
