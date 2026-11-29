import { Store } from '../../src/store.js';
import { Engine } from '../../src/engine.js';
import { server } from '../../src/server/index.js';
import { listen } from './http-server.js';

const store = new Store(process.argv[2]!);
const engine = new Engine(store, 120, 'owner/project');
engine.gitRunner = null;
const http = server(engine, [{ id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' }]);
const { url, close } = await listen(http);
process.send!({ url });
process.on('message', () => { void close().then(() => store.close()).finally(() => process.exit(0)); });
