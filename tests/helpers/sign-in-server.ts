import { Store } from '../../src/store.js';
import { Engine } from '../../src/engine.js';
import { server } from '../../src/server/index.js';
import { listen } from './http-server.js';

/** A fresh control plane on `database`: its own store, engine and sign-in table, sharing only the database. */
export async function startSignInServer(database: string) {
  const store = new Store(database);
  const engine = new Engine(store, 120, 'owner/project');
  engine.gitRunner = null;
  const { url, close } = await listen(server(engine, [{ id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' }]));
  return { url, close: async () => { await close(); await store.close(); } };
}

export { signInDatabase } from './sign-in-database.js';
export { HumanSignIn, maxSignInLinks, maxSignInSessions, signInLinkTtlMs, signInSessionTtlMs } from '../../src/server/auth.js';
