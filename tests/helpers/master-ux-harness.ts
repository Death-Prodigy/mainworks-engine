import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { Engine } from '../../src/engine.js';
import { server } from '../../src/server.js';
import { loopPanesRegistry } from '../../src/model/loop-presence.js';
import { repositoryPolicy, setRepositoryPolicy } from '../../src/model-boundary/repository-policy.js';
import { bridgeTerminals } from '../../src/master/terminal-bridge.js';
import type { SessionReader, TerminalStream, terminalStream } from '../../src/master/terminal-session.js';
import type { Principal } from '../../src/model.js';
import { listen } from './http-server.js';
import { cgroupBrowserWorkers } from './run-tests.js';
import { temporaryDirectory } from './temp-dirs.js';
import { lifecycle } from './work-lifecycle.js';

const thousandLines = Array.from({ length: 1000 }, (_, i) => `earlier line ${String(i).padStart(4, '0')}\n`).join('');

/** Parses a Linux CPU list like "0-3,8,10-11" into individual CPU indices. */
function parseCpuList(list: string): number[] {
  const cpus: number[] = [];
  for (const part of list.trim().split(',')) {
    if (!part) continue;
    const [start, end] = part.split('-').map(Number);
    if (!Number.isInteger(start)) continue;
    for (let cpu = start; cpu <= (Number.isInteger(end) ? end : start); cpu++) cpus.push(cpu);
  }
  return cpus;
}

/** Reads the process's current allowed CPU list on Linux, or null elsewhere. */
function currentCpuList(): string | null {
  try {
    return readFileSync('/proc/self/status', 'utf8').match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

/** Pins this process (and the threads/children it spawns) to `cpuList`; call the returned function in `finally` to restore. */
function pinToCpus(cpuList: string | null, originalList: string | null): () => void {
  if (!cpuList || !originalList) return () => {};
  const result = spawnSync('taskset', ['-cp', cpuList, String(process.pid)], { stdio: 'ignore' });
  if (result.status !== 0) return () => {};
  return () => { spawnSync('taskset', ['-cp', originalList, String(process.pid)], { stdio: 'ignore' }); };
}

/**
 * Bounded Playwright worker count for tests/master-page-ux-stable.test.ts (GY-4264): caps at 4
 * (the proven GY-3856 ceiling) and honors PLAYWRIGHT_WORKERS, cgroupBrowserWorkers() and CPUs so
 * parallel Chromium browsers do not starve the shard or the single-process test server.
 */
export function masterUxPlaywrightWorkers(options: {
  env?: NodeJS.ProcessEnv;
  cgroup?: number | null;
  cpus?: number;
} = {}): number {
  const env = options.env ?? process.env;
  const cgroup = options.cgroup === undefined ? cgroupBrowserWorkers() : options.cgroup;
  const cpus = options.cpus ?? availableParallelism();
  let limit = Math.min(4, Math.max(1, Math.floor(cpus)));
  const envWorkers = Number(env.PLAYWRIGHT_WORKERS);
  if (Number.isFinite(envWorkers) && envWorkers >= 1) limit = Math.min(limit, Math.floor(envWorkers));
  if (cgroup !== null && Number.isFinite(cgroup) && cgroup >= 1) limit = Math.min(limit, Math.floor(cgroup));
  return Math.max(1, limit);
}

/**
 * GY-4267: bounds both Playwright workers and Linux CPU affinity (`taskset`) to at most 4 cores
 * and at most half the machine's allowed cores, mirroring GY-4209's browser-specs-stable-under-load
 * so master-page-ux load tests never spill across every core and slow sibling trial shards.
 */
export function boundedMasterUxWorkers(options: {
  env?: NodeJS.ProcessEnv;
  cgroup?: number | null;
  allowedCpus?: number[];
  originalCpuList?: string | null;
  pid?: number;
} = {}): {
  workers: number;
  pinnedCpus: number[];
  pinnedCpuList: string | null;
  originalCpuList: string | null;
  pin: () => () => void;
} {
  const originalCpuList = options.originalCpuList === undefined ? currentCpuList() : options.originalCpuList;
  const allowedCpus = options.allowedCpus ?? (originalCpuList ? parseCpuList(originalCpuList) : []);
  const totalCpus = allowedCpus.length || availableParallelism();
  const halfCpus = Math.max(1, Math.floor(totalCpus / 2));
  const workers = Math.min(masterUxPlaywrightWorkers({ env: options.env, cgroup: options.cgroup, cpus: totalCpus }), halfCpus);
  const pid = options.pid ?? process.pid;
  const maxOffset = Math.max(0, allowedCpus.length - workers);
  const offset = maxOffset > 0 ? pid % (maxOffset + 1) : 0;
  const pinnedCpus = allowedCpus.length ? allowedCpus.slice(offset, offset + workers) : [];
  const pinnedCpuList = pinnedCpus.length ? pinnedCpus.join(',') : null;
  return {
    workers,
    pinnedCpus,
    pinnedCpuList,
    originalCpuList,
    pin: () => pinToCpus(pinnedCpuList, originalCpuList),
  };
}

/**
 * Delays `/api/*` HTTP responses on `http` by a fixed `delayMs` (idle timer, no CPU load)
 * so browser tests can exercise slow API responses deterministically (GY-4420).
 */
export function delayApiResponses(http: Server, delayMs: number): void {
  if (delayMs <= 0) return;
  const listeners = http.listeners('request') as Array<(req: IncomingMessage, res: ServerResponse) => void>;
  http.removeAllListeners('request');
  http.on('request', (req, res) => {
    if (!req.url?.startsWith('/api/')) {
      for (const listener of listeners) listener(req, res);
      return;
    }
    const timer = setTimeout(() => {
      if (res.destroyed) return;
      for (const listener of listeners) listener(req, res);
    }, delayMs);
    res.on('close', () => clearTimeout(timer));
  });
}

/**
 * In-process equivalent of fixtures/herdr-terminal-stub/herdr.cjs (GY-3856): produces the exact
 * same scrollback, session headers, live frames, resize and input echo/logging without spawning
 * ~240 Node.js subprocesses across 40 test runs under trial CPU contention, and tracks active
 * streams so slot.reset() ends them synchronously before switching logFile (GY-4264).
 */
export function createInProcessHerdrStream(
  stateFile: string,
  getLogFile: () => string,
  options: {
    skipScrollbackPanes?: ReadonlySet<string>;
    delayFirstFrameMs?: (pane: string, attachCount: number) => number;
    delayEmitMs?: number;
    beforeOpening?: (pane: string) => Promise<void>;
    beforeHello?: (pane: string | null) => Promise<void>;
  } = {},
): {
  open: typeof terminalStream;
  endAll: () => Promise<void>;
} {
  const active = new Set<TerminalStream>();
  const attachCounts = new Map<string, number>();
  const open: typeof terminalStream = (request, handlers, session, _instance, refreshMs = 1_000): TerminalStream => {
    let stopped = false, previous = '', pane: string | null | undefined, activePane: string | null = null;
    let cols = Number(request.cols) || 80, rows = Number(request.rows) || 24;
    const mode = request.control ? 'control' : 'observe';
    const pendingInput: unknown[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frameTimer: ReturnType<typeof setTimeout> | undefined;
    const emitTimers = new Set<ReturnType<typeof setTimeout>>();
    const clearEmitTimers = () => {
      for (const emitTimer of emitTimers) clearTimeout(emitTimer);
      emitTimers.clear();
    };
    const log = (entry: unknown) => { const file = getLogFile(); if (file) appendFileSync(file, `${JSON.stringify(entry)}\n`); };
    const emit = (value: unknown) => {
      if (stopped) return;
      const line = JSON.stringify(value);
      const delayMs = options.delayEmitMs ?? 0;
      if (delayMs > 0) {
        const emitTimer = setTimeout(() => {
          emitTimers.delete(emitTimer);
          if (!stopped) handlers.line(line);
        }, delayMs);
        emitTimers.add(emitTimer);
        return;
      }
      handlers.line(line);
    };
    const frame = (text: string) => emit({ type: 'terminal.frame', seq: 0, encoding: 'ansi', width: cols, height: rows, full: false, bytes: Buffer.from(text).toString('base64') });
    const readState = async () => { try { return JSON.parse(await readFile(stateFile, 'utf8')); } catch { return {}; } };
    const handleCommand = (command: any) => {
      if (!activePane || stopped) return;
      log({ mode, pane: activePane, command });
      if (command.type === 'terminal.input') frame(String(command.text).replace(/\r/g, '\r\n'));
      if (command.type === 'terminal.resize' && mode !== 'observe') { cols = Number(command.cols); rows = Number(command.rows); log({ pane: activePane, size: { cols, rows } }); }
      if (command.type === 'terminal.release') { stopped = true; clearTimeout(timer); clearTimeout(frameTimer); clearEmitTimers(); }
    };
    const refresh = async () => {
      try {
        const current = request.master && session ? await session() : { pane: request.pane, account: null, runtime: null, state: request.pane ? 'unknown' : 'absent' };
        if (stopped) return;
        const serialized = JSON.stringify(current);
        if (!previous) await options.beforeHello?.(current.pane);
        if (stopped) return;
        if (serialized !== previous) { emit({ type: previous ? 'session' : 'hello', session: current, pane: current.pane, mode }); previous = serialized; }
        if (pane !== current.pane) {
          pendingInput.length = 0;
          if (activePane) { log({ mode, pane: activePane, detached: true }); activePane = null; }
          pane = current.pane;
          if (pane) {
            const state = await readState();
            if (stopped) return;
            if (!options.skipScrollbackPanes?.has(pane)) {
              log({ args: ['pane', 'read', pane, '--source', 'recent', '--lines', '1000', '--ansi'] });
              emit({ type: 'scrollback', data: state.gap ? `${thousandLines}${state.gap}\r\n` : thousandLines });
            }
            activePane = pane;
            log({ args: ['terminal', 'session', mode, pane, '--cols', String(cols), '--rows', String(rows)] });
            const master = state.master ?? { account: 'master-agent', runtime: 'claude', agentName: 'master' };
            const attachCount = (attachCounts.get(pane) ?? 0) + 1;
            attachCounts.set(pane, attachCount);
            const emitOpening = async () => {
              await options.beforeOpening?.(pane!);
              if (stopped || activePane !== pane) return;
              emit({ type: 'session', session: { pane, account: master.account ?? null, runtime: master.runtime ?? null, state: state.status ?? 'working', since: state.since ?? null } });
              frame(`\x1b[?2004hscreen of ${pane}\r\n`);
              for (const command of pendingInput.splice(0)) handleCommand(command);
            };
            const delayMs = options.delayFirstFrameMs?.(pane, attachCount) ?? 0;
            if (delayMs > 0) frameTimer = setTimeout(emitOpening, delayMs);
            else emitOpening();
          }
        }
      } catch (error) { if (!stopped) handlers.exit(error instanceof Error ? error.message : String(error)); }
      if (!stopped && request.master) timer = setTimeout(refresh, refreshMs);
    };
    const stream: TerminalStream = {
      send: (command: any) => {
        if (command.type === 'terminal.resize') { cols = Number(command.cols); rows = Number(command.rows); }
        if (activePane) handleCommand(command);
        else if (pane && !stopped && command.type === 'terminal.input') pendingInput.push(command);
      },
      end: () => {
        active.delete(stream);
        stopped = true;
        clearTimeout(timer);
        clearTimeout(frameTimer);
        clearEmitTimers();
        if (activePane) { log({ mode, pane: activePane, detached: true }); activePane = null; }
        return Promise.resolve();
      },
    };
    active.add(stream);
    void refresh();
    return stream;
  };
  return {
    open,
    endAll: async () => { for (const stream of [...active]) await stream.end(); },
  };
}

export interface MasterUxSlotContext {
  index: number;
  site: string;
  stateFile: string;
  readPane: () => Promise<string | null>;
}

export interface MasterUxServerOptions {
  count?: number;
  tempPrefix?: string;
  streamOptions?: Parameters<typeof createInProcessHerdrStream>[2];
  onServer?: (http: Server, slot: MasterUxSlotContext) => void;
  onTerminalUpgrade?: (slot: MasterUxSlotContext & { drops: number }) => void;
  beforeDropTerminals?: (slot: MasterUxSlotContext & { drops: number }) => Promise<void> | void;
}

const initialMaster = () => ({
  master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' },
  status: 'idle',
  gap: '',
});

/**
 * Starts one shared Engine-backed HTTP server + in-process terminal bridge per slot plus a
 * control server for `/slot/:index/(reset|drop-terminals)` used by the master-page-ux tests.
 */
export async function startMasterUxServers(engine: Engine, options: MasterUxServerOptions = {}) {
  const count = options.count ?? 1;
  const tempPrefix = options.tempPrefix ?? 'master-ux';
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
  const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
  const coordinator: Principal = { id: 'executor-a', role: 'coordinator' };
  loopPanesRegistry(engine).observe({ configHome: null, session: null, host: 'host-1', running: true, master: 'w1:master' });
  const item = await lifecycle(engine, operator, { type: 'chore', title: 'Watch a worker', criteria: [{ id: 'AC-1', text: 'Proven', proofs: ['e2e:fixture'] }] }, { claim: worker });
  await engine.execute(coordinator, 'session', item.id, {
    id: 'worker-1', kind: 'implementation', runtime: 'claude', host: 'host-1', workspace: 'w1', agentName: 'work-claude',
    pane: 'w1:worker', attach: 'herdr pane attach w1:worker --workspace w1', subject: `${item.key}: Watch a worker`,
    state: 'running', observed: 'working', observedAt: new Date().toISOString(),
  }, randomUUID());

  const principals = [
    { ...operator, token: 'test-human-operator' } as any,
    { id: 'watcher', role: 'coordinator', token: 'test-reader' } as any, // watches the Lead's pane read-only
    { ...worker, token: 'test-worker' } as any,
    { ...coordinator, token: 'test-coordinator' } as any,
    { id: 'install-a', role: 'reporter', token: 'test-install-a' },
  ];

  interface Slot {
    site: string;
    url: string;
    ctx: MasterUxSlotContext;
    close: () => Promise<void>;
    stopBridge: () => void;
    endStreams: () => Promise<void>;
    dropTerminals: () => void;
    reset: (nextLogFile: string) => Promise<void>;
  }
  const slots: Slot[] = [];
  let boots = 0;
  let drops = 0;

  for (let index = 0; index < count; index++) {
    const site = await temporaryDirectory(count === 1 ? tempPrefix : `${tempPrefix}-s${index}`);
    const stateFile = join(site, 'master.daemon.json');
    await writeFile(stateFile, JSON.stringify(initialMaster()));
    let logFile = join(site, 'herdr-0.log');
    const readPane = async (): Promise<string | null> => {
      const state = JSON.parse(await readFile(stateFile, 'utf8'));
      return state.master?.pane ?? null;
    };
    const ctx: MasterUxSlotContext = { index, site, stateFile, readPane };
    const http = server(engine, principals);
    options.onServer?.(http, ctx);
    // GY-4450: each GET / is one boot of the whole dashboard in the slot's browser.
    http.on('request', req => { if (req.method === 'GET' && (req.url === '/' || req.url?.startsWith('/?'))) boots++; });
    const sockets = new Set<Duplex>();
    http.on('upgrade', (req, socket) => {
      if (!req.url?.startsWith('/api/terminal?')) return;
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      options.onTerminalUpgrade?.({ ...ctx, drops });
    });
    const { url, close } = await listen(http);
    const readSession: SessionReader = async () => {
      const state = JSON.parse(await readFile(stateFile, 'utf8'));
      const master = state.master ?? {};
      return { account: master.account ?? null, runtime: master.runtime ?? null, pane: master.pane ?? null, state: master.pane ? (state.status ?? 'idle') : 'absent', since: master.startedAt ?? null };
    };
    const streams = createInProcessHerdrStream(stateFile, () => logFile, options.streamOptions);
    const bridgeStopping = new AbortController();
    await new Promise<void>(done => bridgeTerminals(url, 'test-coordinator', bridgeStopping.signal, done, readSession, undefined, 20, streams.open));
    slots.push({
      site, url, ctx, close,
      stopBridge: () => { bridgeStopping.abort(); },
      endStreams: () => streams.endAll(),
      dropTerminals: () => { for (const socket of sockets) socket.destroy(); },
      reset: async (nextLogFile: string) => {
        await streams.endAll();
        for (const socket of sockets) socket.destroy();
        logFile = nextLogFile;
      },
    });
  }

  const { url: controlUrl, close: closeControl } = await listen(async (req, res) => {
    const match = req.url?.match(/^\/slot\/(\d+)\/(reset|drop-terminals)$/);
    const slot = match ? slots[Number(match[1])] : undefined;
    if (!match || !slot || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (match[2] === 'drop-terminals') {
      drops++;
      await options.beforeDropTerminals?.({ ...slot.ctx, drops });
      slot.dropTerminals();
    } else {
      await slot.reset(String(JSON.parse(raw).logFile));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
  });

  const slotInfo = slots.map(({ site, url }) => ({ site, url }));
  return {
    controlUrl,
    slots: slotInfo,
    config: JSON.stringify({ controlUrl, slots: slotInfo }),
    boots: () => boots,
    drops: () => drops,
    close: async () => {
      await closeControl();
      for (const slot of slots) {
        slot.stopBridge();
        await slot.endStreams();
        slot.dropTerminals();
        await slot.close();
      }
    },
  };
}
