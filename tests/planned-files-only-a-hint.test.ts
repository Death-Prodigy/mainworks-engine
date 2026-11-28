import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDatabase } from './helpers/postgres.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { gitRunnerFor } from '../src/merge-writer/local-observation.js';
import { masterConfigSchema, type WorkerProfile } from '../src/master/profiles.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { type DaemonEffects } from '../src/daemon/effects.js';
import type { Principal, Work } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { lifecycle } from './helpers/work-lifecycle.js';

// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

/**
 * GY-2875 AC-1: plannedFiles is only a hint. Nothing requests, widens, derives, splits, researches,
 * triages or judges an item: a head that changes files outside the item's planned files is
 * accepted as it stands, and an item planned on twelve source files is dispatched whole.
 */
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const worker: Principal = { id: 'implementer', role: 'worker' };
let store: Store, engine: Engine, root: string, head: string;

async function commit(cwd: string, path: string, text: string, message: string) {
  await mkdir(join(cwd, path, '..'), { recursive: true });
  await writeFile(join(cwd, path), text); git(cwd, 'add', '--', path); git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}
before(async () => {
  root = await realpath(await temporaryDirectory('planned-files-hint'));
  const { root: checkout } = await gitRepo({ root: join(root, 'checkout'), origin: true, files: { 'src/planned.ts': 'export const planned = 1;\n' } });
  const worktree = join(checkout, '.graphyard', 'worktrees', 'GY-1-1');
  git(checkout, 'worktree', 'add', '-q', '-b', 'graphyard/gy-1-1', worktree);
  // The head changes nothing it planned: only files outside its plannedFiles.
  await commit(worktree, 'src/elsewhere.ts', 'export const elsewhere = 1;\n', 'outside the plan');
  head = await commit(worktree, 'docs/unplanned.md', '# Unplanned\n', 'docs outside the plan');

  store = await withDatabase('planned-files-only-a-hint'); await store.init();
  engine = new Engine(store, 120, 'owner/project');
  engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
});
after(async () => { if (store) await store.close(); });

const retired = ['scopeRequest', 'carriedScopeRequest', 'heldGroundings', 'scopeDecision', 'parent', 'children', 'researchBrief', 'decomposition', 'split', 'research', 'triage', 'pendingFollowUps', 'blockerProbe'];
const events = async (id: string) => (await store.pool.query('SELECT kind FROM events WHERE work_id=$1', [id])).rows.map(row => row.kind as string);
const judged = /^(scope|decomposition|research|triage|decision|blocker)\./;

test('unit:planned-files-only-a-hint — the scope, split, research and triage modules are gone', async () => {
  for (const module of ['decomposition', 'decomposition-step', 'research', 'triage', 'daemon/cycle-triage', 'daemon/cycle-blockers', 'model/blocker-class']) {
    const path = `../src/${module}.js`;
    await assert.rejects(import(path), `src/${module}.ts is deleted`);
  }
});

test('unit:planned-files-only-a-hint — a head outside the item\'s plannedFiles is accepted with no scope request, hold, blocker or decision', async () => {
  const submitted = await lifecycle(engine, operator, { type: 'chore',  title: 'Hinted', plannedFiles: ['src/planned.ts'], criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:planned-files-only-a-hint', 'e2e:fixture'] }] }, { claim: worker, pull: true, workspace: { host: 'test', path: '/tmp/planned-files-hint', branch: 'graphyard/gy-1-1' }, submit: { head } });
  assert.equal(submitted.candidate?.sha, head, 'the head is the candidate');
  assert.equal(submitted.submission?.epoch, 1, 'the submission is accepted');
  assert.deepEqual([...submitted.observation?.files ?? []].sort(), ['docs/unplanned.md', 'src/elsewhere.ts'], 'every changed file is outside the plan');
  assert.equal(submitted.blocker, null, 'no blocker');
  assert.equal(submitted.humanRequest ?? null, null, 'no human request');
  assert.equal(submitted.violations.length, 0, 'no violation');
  for (const field of retired) assert.equal(field in submitted, false, `no ${field}`);
  assert.ok(!submitted.gates.some(gate => gate.reasons.some(reason => /\bscope\b|plannedFiles|planned files/i.test(reason))), 'no gate holds it on its scope');
  assert.deepEqual((await events(submitted.id)).filter(kind => judged.test(kind)), [], 'nothing requested, widened or judged it');
});

test('unit:planned-files-only-a-hint — an item with twelve planned source files is dispatched whole on the next cycle, with no decomposition or research record', async () => {
  const planned = Array.from({ length: 12 }, (_, index) => `src/module-${index + 1}.ts`);
  let w = await lifecycle(engine, operator, { type: 'chore',  title: 'Broad', plannedFiles: planned, criteria: [1, 2, 3, 4, 5, 6].map(n => ({ id: `AC-${n}`, text: `Behaviour ${n}`, proofs: [`unit:broad-${n}`, 'e2e:fixture'] })) });
  const directory = await temporaryDirectory('planned-files-hint-loop');
  const credential = join(directory, 'token');
  await writeFile(credential, 'token-'.padEnd(40, 'x'), { mode: 0o600 });
  const profile: WorkerProfile = { name: 'codex-a', principal: 'codex-a', agentName: 'agent-codex-a', mode: 'launch', kind: 'codex', credentialFile: credential, agentArgs: [], approvals: 'auto', environment: {} };
  // An installation that still names research and split settings, with a run that never answers: nothing reads them.
  const base = masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', credentialFile: credential, cliPath: fileURLToPath(new URL('../bin/graphyard.mjs', import.meta.url)),
    repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'graphyard-master-project', autoMerge: true, mergeMethod: 'merge', workers: [profile] });
  const config = masterConfigSchema.parse({ ...base, run: { ...base.run, research: { command: 'pi' }, decomposition: { maxCriteria: 4 } } });
  const dispatched: Work[] = [], writes: string[] = [];
  const silent = { name: 'silent', start: () => ({ id: randomUUID(), events: [], onEvent: () => () => {}, cancel() {}, result: () => new Promise(() => {}) }) };
  const stale = { research: { cwd: directory, runner: silent }, recordResearch: async () => { writes.push('research'); }, recordDecomposition: async () => { writes.push('decomposition'); }, recordTriage: async () => { writes.push('triage'); } };
  const effects: DaemonEffects = { ...stale as object,
    agents: () => [], credentials: async items => Object.fromEntries(items.map(item => [item.name, { available: true, reason: null }])),
    snapshot: async () => ({ work: (await store.list()).filter(item => item.id === w.id), now: new Date().toISOString() }),
    closeSession: () => {}, dispatch: async item => { dispatched.push(item); },
    persist: async () => {},
  };
  const state = emptyDaemonState(config);
  await runCycle(config, state, effects, Date.now, undefined, () => {});
  assert.deepEqual(dispatched.map(item => item.key), [w.key], 'the item itself is offered to a worker on the next cycle');
  assert.deepEqual(writes, [], 'no split, research or triage record was written');
  const after = (await store.list()).find(item => item.id === w.id)!;
  assert.equal(after.criteria.length, 6, 'whole: every criterion stays on the one item');
  for (const field of retired) assert.equal(field in after, false, `no ${field}`);
  assert.equal((await store.list()).length, 2, 'no child item was filed');
  assert.deepEqual(Object.keys(state.actions).filter(key => /^(decomposition|research|triage):/.test(key)), [], 'the loop ran no split or research');
  assert.deepEqual((await events(w.id)).filter(kind => judged.test(kind)), []);
});
