// A fresh process deliberately has no launch bearer registrations from its predecessor.
import { Store } from '../../src/store.js';
import { Engine } from '../../src/engine.js';
import { server } from '../../src/server.js';
import { listen } from './http-server.js';

const store = new Store(process.argv[2]!);
const engine = new Engine(store, 120, 'owner/project');
engine.gitRunner = null;
const http = server(engine, [
  { id: 'master', role: 'coordinator', token: 'restart-test-master' },
  { id: 'implementer', role: 'worker', token: 'restart-test-worker' },
]);
const { url, close } = await listen(http);
process.send!({ url, pid: process.pid });
process.on('message', () => { void close().then(() => store.close()).finally(() => process.exit(0)); });
