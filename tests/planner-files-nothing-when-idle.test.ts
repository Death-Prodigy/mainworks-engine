import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { emptyDaemonState } from '../src/daemon/state.js';
import { runCycle } from '../src/daemon/cycle.js';
import { parsePlannerDrafts, plannerPrompt } from '../src/daemon/planner.js';
import { runPlanner } from '../src/master/planner.js';
import { masterConfigSchema, type MasterConfig, type WorkerProfile } from '../src/master/profiles.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const proof = 'integration:planner-files-nothing-when-idle';
const start = Date.parse('2026-11-29T18:00:00Z');

function makeConfig(root: string): MasterConfig {
  const workers: WorkerProfile[] = [{
    name: 'w1',
    principal: 'worker-1',
    agentName: 'agent-w1',
    mode: 'launch',
    kind: 'claude',
    credentialFile: '/outside/w1.token',
    agentArgs: [],
    environment: {},
  } as unknown as WorkerProfile];
  return masterConfigSchema.parse({
    version: 1,
    url: 'https://mainworks.example',
    repository: 'owner/frozen-install',
    credentialFile: join(root, 'coordinator.token'),
    cliPath: '/bin/mainworks',
    hostId: 'planner-host',
    baseBranch: 'main',
    masterAgentName: 'master',
    workers,
  });
}

async function runIdleCycle(plannerOutput: string) {
  const root = await temporaryDirectory('planner-files-nothing-when-idle');
  const config = makeConfig(root);
  const state = emptyDaemonState(config);
  state.projectMemory.brief = {
    markdown: '## Problem\nFrozen install with no buildable work.',
    updatedAt: new Date(start).toISOString(),
    by: 'owner',
    why: 'fixture',
    history: [],
  };
  const prompts: string[] = [];
  const created: Record<string, unknown>[] = [];
  const logs: string[] = [];

  await runCycle(config, state, {
    snapshot: async () => ({ work: [], now: new Date(start).toISOString() }),
    agents: () => [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }],
    credentials: async () => ({ w1: { available: true, reason: null } }),
    closeSession: () => {},
    persist: async () => {},
    dispatch: async () => ({ pane: 'p1', epoch: 1 }),
    masterSession: {
      wake: async () => {},
      launch: async () => ({ agentName: 'master', pane: 'pM', runtime: 'codex', account: 'a', session: 's' }),
    },
    planner: input => runPlanner(root, config, input, {
      flow: async () => null,
      workSnapshot: async () => ({ work: [], now: new Date(start).toISOString() }),
      growingSourceFiles: async () => [],
      select: async () => ({
        account: { name: 'planner-acct', kind: 'claude', environment: {} } as any,
        health: null,
        skipped: [],
        release: async () => true,
      }),
      headless: async (_command, args, options) => {
        prompts.push(options.stdin ?? args.at(-1) ?? '');
        return plannerOutput;
      },
      createWork: async payload => {
        created.push(payload);
        return { key: `GY-${6000 + created.length}` };
      },
    }),
  }, () => start, undefined, line => logs.push(line));

  return { prompts, created, logs, state };
}

test(`${proof} — prompt allows an empty array and parsePlannerDrafts drops placeholder drafts while keeping real ones`, () => {
  const prompt = plannerPrompt({
    brief: '## Problem\nFrozen install.',
    flow6h: null,
    openTitles: [],
    now: start,
  });

  assert.match(prompt, /empty array|\[\]/i, `prompt tells the planner an empty array is valid when idle:\n${prompt}`);
  assert.doesNotMatch(prompt, /JSON array of 1 to 3 objects/i, `prompt no longer forces at least 1 draft:\n${prompt}`);

  assert.deepEqual(parsePlannerDrafts('[]'), [], 'empty array parses to no drafts');
  assert.deepEqual(
    parsePlannerDrafts(JSON.stringify([
      { title: 'No buildable work, close this draft', why: 'Install is frozen; close this draft.', simplest: 'Close it.' },
      { title: 'Check frozen board', why: 'There is no buildable work right now.', simplest: 'Nothing to build.' },
      { title: 'Placeholder for idle board', why: 'Please close this draft because the repo is frozen.', simplest: 'Close this item.' },
    ])),
    [],
    'placeholder drafts saying there is no buildable work or asking to be closed are dropped',
  );

  // Real drafts mentioning "close" in a product context are preserved alongside dropped placeholders.
  const mixed = parsePlannerDrafts(JSON.stringify([
    { title: 'No buildable work, close this draft', why: 'Nothing to propose.', simplest: 'Close it.' },
    { title: 'Close stale session dialog on Escape', why: 'Owners can dismiss the modal with one key.', simplest: 'Handle Escape in the dialog.' },
  ]));
  assert.equal(mixed.length, 1, 'real draft is preserved when a placeholder draft is dropped');
  assert.equal(mixed[0]!.title, 'Close stale session dialog on Escape');
});

test(`${proof} — planner run with empty array or placeholder draft files no item and logs one line saying so`, async () => {
  const emptyRun = await runIdleCycle('[]');
  assert.equal(emptyRun.prompts.length, 1, 'planner ran once for empty array output');
  assert.equal(emptyRun.created.length, 0, 'empty array files no item');
  const emptyPlannerLogs = emptyRun.logs.filter(line => line.includes('planner'));
  assert.equal(emptyPlannerLogs.length, 1, `expected one planner log line, got:\n${emptyRun.logs.join('\n')}`);
  assert.match(emptyPlannerLogs[0]!, /0 drafts|nothing buildable|no buildable work/i);

  const placeholderRun = await runIdleCycle(JSON.stringify([
    { title: 'No buildable work, close this draft', why: 'Frozen install has no buildable work; close this draft.', simplest: 'Close it.' },
  ]));
  assert.equal(placeholderRun.prompts.length, 1, 'planner ran once for placeholder draft output');
  assert.equal(placeholderRun.created.length, 0, 'placeholder draft files no item');
  const placeholderPlannerLogs = placeholderRun.logs.filter(line => line.includes('planner'));
  assert.equal(placeholderPlannerLogs.length, 1, `expected one planner log line, got:\n${placeholderRun.logs.join('\n')}`);
  assert.match(placeholderPlannerLogs[0]!, /0 drafts|nothing buildable|no buildable work/i);
});
