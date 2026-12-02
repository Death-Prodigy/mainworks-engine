import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { masterStatusReport } from '../../src/cli/master-status.js';
import { runCycle } from '../../src/daemon/cycle.js';
import type { DaemonEffects } from '../../src/daemon/effects.js';
import { daemonStatePath, emptyDaemonState, type DaemonState } from '../../src/daemon/state.js';
import { herdrSubcommand, isHerdrCommand } from '../../src/master/herdr.js';
import type { GrowingSourceFile } from '../../src/daemon/planner.js';
import { runPlanner } from '../../src/master/planner.js';
import { masterConfigSchema, type MasterConfig, type WorkerProfile } from '../../src/master/profiles.js';
import type { Work } from '../../src/model.js';
import type { FlowReport } from '../../src/server/flow.js';
import { gitRepo } from './git-repo.js';
import { temporaryDirectory } from './temp-dirs.js';
import { workFixture } from './work-fixture.js';

const MINUTE = 60_000;
const DEFAULT_START = Date.parse('2026-11-25T10:00:00Z');

export function makeWork(key: string, overrides: Partial<Work> = {}, at: number | string = DEFAULT_START): Work {
  const stamp = typeof at === 'number' ? new Date(at).toISOString() : at;
  return workFixture({
    key,
    title: `Work ${key}`,
    priority: 1,
    criteria: [{ id: 'AC-1', text: 'Works', proofs: ['e2e:fixture'] }],
    gates: [],
    sessions: [],
    createdAt: stamp,
    updatedAt: stamp,
    stageEnteredAt: stamp,
    ...overrides,
  });
}

export function workerProfiles(count: number): WorkerProfile[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `w${i + 1}`,
    principal: `worker-${i + 1}`,
    agentName: `agent-w${i + 1}`,
    mode: 'launch',
    kind: 'claude',
    credentialFile: `/outside/w${i + 1}.token`,
    agentArgs: [],
    environment: {},
  } as unknown as WorkerProfile));
}

export function runningSession(
  id: string,
  at: number | string = DEFAULT_START,
  overrides: Partial<NonNullable<Work['sessions']>[number]> = {},
): NonNullable<Work['sessions']>[number] {
  const stamp = typeof at === 'number' ? new Date(at).toISOString() : at;
  return {
    id,
    kind: 'implementation',
    principal: 'worker-1',
    runtime: 'claude',
    host: 'planner-host',
    subject: id,
    state: 'running',
    startedAt: stamp,
    updatedAt: stamp,
    ...overrides,
  } as unknown as NonNullable<Work['sessions']>[number];
}

export function plannerMasterConfig(
  directory: string,
  options: {
    repository?: string;
    hostId?: string;
    workers?: number | WorkerProfile[];
    url?: string;
    cliPath?: string;
    credentialFile?: string;
    run?: Partial<MasterConfig['run']>;
    operatorAgent?: MasterConfig['operatorAgent'];
  } = {},
): MasterConfig {
  const workers = Array.isArray(options.workers) ? options.workers : workerProfiles(options.workers ?? 4);
  return masterConfigSchema.parse({
    version: 1,
    url: options.url ?? 'https://mainworks.example',
    repository: options.repository ?? 'owner/planner-fixture',
    credentialFile: options.credentialFile ?? join(directory, 'coordinator.token'),
    cliPath: options.cliPath ?? '/bin/mainworks',
    hostId: options.hostId ?? 'planner-host',
    baseBranch: 'main',
    githubAppId: 1234,
    masterAgentName: 'master',
    workers,
    ...(options.run ? { run: options.run } : {}),
    ...(options.operatorAgent ? { operatorAgent: options.operatorAgent } : {}),
  });
}

export interface PlannerCycleOptions {
  label?: string;
  directory?: string;
  repository?: string;
  hostId?: string;
  start?: number;
  work?: Work[];
  workers?: number;
  config?: MasterConfig;
  brief?: string;
  masterPresent?: boolean;
  allowLaunches?: boolean;
  withPlanner?: boolean;
  nextNum?: number;
  flow?: () => Promise<FlowReport | null>;
  workSnapshot?: boolean;
  growingSourceFiles?: () => Promise<readonly GrowingSourceFile[]> | readonly GrowingSourceFile[];
  plannerOutput?: string | ((pass: number) => string);
  createWork?: (payload: Record<string, unknown>, idempotencyKey: string) => Promise<{ key?: string } | null>;
  dispatch?: (item: Work, now: number, setWork: (next: Work[]) => void, getWork: () => Work[]) => Promise<{ pane: string; epoch: number }>;
}

const defaultPlannerOutput = (pass: number) =>
  JSON.stringify([
    { title: `Pass ${pass} draft 1`, why: 'Feeds idle builders.', simplest: 'Small change 1.' },
    { title: `Pass ${pass} draft 2`, why: 'Feeds idle builders.', simplest: 'Small change 2.' },
    { title: `Pass ${pass} draft 3`, why: 'Feeds idle builders.', simplest: 'Small change 3.' },
    { title: `Pass ${pass} draft 4 over cap`, why: 'Must be dropped.', simplest: 'Over cap of 3.' },
  ]);

export async function plannerCycleFixture(options: PlannerCycleOptions = {}) {
  const label = options.label ?? 'planner-fixture';
  const directory = options.directory ?? (await temporaryDirectory(label));
  await mkdir(join(directory, '.graphyard'), { recursive: true });
  const start = options.start ?? DEFAULT_START;
  const hostId = options.hostId ?? 'planner-host';
  const config =
    options.config ??
    plannerMasterConfig(directory, {
      repository: options.repository ?? `owner/${label}`,
      hostId,
      workers: options.workers ?? 4,
    });
  const state = emptyDaemonState(config);
  const startIso = new Date(start).toISOString();
  state.lock = { id: 'lock', pid: 1, host: hostId, startedAt: startIso, heartbeatAt: startIso };
  state.projectMemory.brief = {
    markdown: options.brief ?? 'Keep the line fed at 4 to 6 merges an hour.',
    updatedAt: startIso,
    by: 'lead',
    why: 'seed',
    history: [],
  };

  let now = start;
  let work = options.work ?? [];
  let nextNum = options.nextNum ?? 4100;
  let pass = 0;
  let masterPresent = options.masterPresent ?? true;
  let activeConfig = config;
  const prompts: string[] = [];
  const createdPayloads: Record<string, unknown>[] = [];
  const wakes: string[] = [];
  const launches: string[] = [];
  const dispatched: string[] = [];
  const logs: string[] = [];
  const allowLaunches = options.allowLaunches ?? true;
  const getWork = () => work;
  const setWork = (next: Work[]) => {
    work = next;
  };

  const effects: DaemonEffects = {
    snapshot: async () => ({ work, now: new Date(now).toISOString() }),
    agents: () => (masterPresent ? [{ name: 'master', pane_id: 'pM', agent_status: 'idle' }] : []),
    credentials: async () =>
      Object.fromEntries(
        activeConfig.workers.map(w => [
          w.name,
          allowLaunches ? { available: true, reason: null } : { available: false, reason: 'held by the test' },
        ]),
      ),
    closeSession: () => {},
    persist: async () => {},
    dispatch: async item => {
      dispatched.push(item.key);
      if (options.dispatch) return options.dispatch(item, now, setWork, getWork);
      return { pane: 'p1', epoch: 1 };
    },
    masterSession: {
      wake: async (_target, text) => {
        wakes.push(text);
      },
      launch: async text => {
        launches.push(text);
        masterPresent = true;
        return { agentName: 'master', pane: 'pM', runtime: 'codex', account: 'a', session: 's' };
      },
    },
    ...(options.withPlanner === false
      ? {}
      : {
          planner: input =>
            runPlanner(directory, activeConfig, input, {
              flow: options.flow ?? (async () => null),
              ...(options.workSnapshot ? { workSnapshot: async () => ({ work, now: new Date(now).toISOString() }) } : {}),
              ...(options.growingSourceFiles ? { growingSourceFiles: options.growingSourceFiles } : {}),
              select: async () => ({
                account: { name: 'planner-acct', kind: 'claude', environment: {} } as any,
                health: null,
                skipped: [],
                release: async () => true,
              }),
              headless: async (_command, args, opts) => {
                pass += 1;
                prompts.push(opts.stdin ?? args.at(-1) ?? '');
                if (typeof options.plannerOutput === 'function') return options.plannerOutput(pass);
                return options.plannerOutput ?? defaultPlannerOutput(pass);
              },
              createWork: async (payload, idempotencyKey) => {
                createdPayloads.push(payload);
                if (options.createWork) return options.createWork(payload, idempotencyKey);
                const key = `GY-${++nextNum}`;
                const item = makeWork(
                  key,
                  {
                    title: String(payload.title),
                    why: String(payload.why),
                    simplest: String(payload.simplest),
                    stage: 'backlog',
                    ready: false,
                    criteria: (payload.criteria as Work['criteria']) ?? [],
                    origin: payload.origin as Work['origin'],
                  },
                  now,
                );
                work = [...work, item];
                return { key };
              },
            }),
        }),
  };

  return {
    directory,
    config,
    state,
    effects,
    prompts,
    createdPayloads,
    wakes,
    launches,
    dispatched,
    logs,
    now: () => now,
    work: getWork,
    setWork,
    cycle: (overrideConfig?: MasterConfig) => {
      if (overrideConfig) activeConfig = overrideConfig;
      return runCycle(activeConfig, state, effects, () => now, undefined, line => logs.push(line));
    },
    advance: (minutes: number) => {
      now += minutes * MINUTE;
    },
  };
}

export async function plannerMasterStatus(config: MasterConfig, state: DaemonState, work: Work[], now?: number) {
  await writeFile(daemonStatePath(config), JSON.stringify(state));
  const { root } = await gitRepo({ label: 'planner-status' });
  const run = async (command: string, args: string[]) =>
    isHerdrCommand(command)
      ? herdrSubcommand(args)[1] === 'list'
        ? JSON.stringify({ agents: [] })
        : ''
      : `${'c'.repeat(40)}\n`;
  return masterStatusReport(
    root,
    config,
    (async (path: string) =>
      path === 'work-snapshot' ? { work, now: new Date(now ?? Date.now()).toISOString() } : { messages: [] }) as any,
    run,
  );
}
