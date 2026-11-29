import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { loopPanesRegistry } from '../src/model/loop-presence.js';
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { bridgeTerminals } from '../src/master/terminal-bridge.js';
import type { SessionReader, TerminalStream, terminalStream } from '../src/master/terminal-session.js';
import type { Principal } from '../src/model.js';
import { listen } from './helpers/http-server.js';
import { withDatabase } from './helpers/postgres.js';
import { ensureDashboardBuilt, runTests } from './helpers/run-tests.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { lifecycle } from './helpers/work-lifecycle.js';

const workers = 4;
const thousandLines = Array.from({ length: 1000 }, (_, i) => `earlier line ${String(i).padStart(4, '0')}\n`).join('');
const initialMaster = () => ({ master: { agentName: 'master', pane: 'w1:master', account: 'test-account', runtime: 'codex' }, status: 'idle', gap: '' });

function inProcessHerdrStream(stateFile: string, getLogFile: () => string): typeof terminalStream {
  return (request, handlers, session, _instance, refreshMs = 1_000): TerminalStream => {
    let stopped = false, previous = '', pane: string | null | undefined, activePane: string | null = null;
    let cols = Number(request.cols) || 80, rows = Number(request.rows) || 24;
    const mode = request.control ? 'control' : 'observe';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const log = (entry: unknown) => { const file = getLogFile(); if (file) appendFileSync(file, `${JSON.stringify(entry)}\n`); };
    const emit = (value: unknown) => { if (!stopped) handlers.line(JSON.stringify(value)); };
    const frame = (text: string) => emit({ type: 'terminal.frame', seq: 0, encoding: 'ansi', width: cols, height: rows, full: false, bytes: Buffer.from(text).toString('base64') });
    const readState = async () => { try { return JSON.parse(await readFile(stateFile, 'utf8')); } catch { return {}; } };
    const refresh = async () => {
      try {
        const current = request.master && session ? await session() : { pane: request.pane, account: null, runtime: null, state: request.pane ? 'unknown' : 'absent' };
        if (stopped) return;
        const serialized = JSON.stringify(current);
        if (serialized !== previous) { emit({ type: previous ? 'session' : 'hello', session: current, pane: current.pane, mode }); previous = serialized; }
        if (pane !== current.pane) {
          if (activePane) { log({ mode, pane: activePane, detached: true }); activePane = null; }
          pane = current.pane;
          if (pane) {
            const state = await readState();
            if (stopped) return;
            // w1:returned sends its opening live frame without a scrollback snapshot to prove the
            // live terminal replaces the previous pane's history on the first frame after a pane
            // change or dropped terminal, not only on scrollback.
            if (pane !== 'w1:returned') {
              emit({ type: 'scrollback', data: state.gap ? `${thousandLines}${state.gap}\r\n` : thousandLines });
            }
            activePane = pane;
            const master = state.master ?? { account: 'master-agent', runtime: 'claude', agentName: 'master' };
            emit({ type: 'session', session: { pane, account: master.account ?? null, runtime: master.runtime ?? null, state: state.status ?? 'working', since: state.since ?? null } });
            frame(`\x1b[?2004hscreen of ${pane}\r\n`);
          }
        }
      } catch (error) { if (!stopped) handlers.exit(error instanceof Error ? error.message : String(error)); }
      if (!stopped && request.master) timer = setTimeout(refresh, refreshMs);
    };
    void refresh();
    return {
      send: (command: any) => {
        if (command.type === 'terminal.resize') { cols = Number(command.cols); rows = Number(command.rows); }
        if (command.type === 'terminal.release') { stopped = true; clearTimeout(timer); }
      },
      end: () => {
        stopped = true;
        clearTimeout(timer);
        activePane = null;
        return Promise.resolve();
      },
    };
  };
}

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

function currentCpuList(): string | null {
  try {
    return readFileSync('/proc/self/status', 'utf8').match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

function pinToCpus(cpuList: string | null, originalList: string | null): () => void {
  if (!cpuList || !originalList) return () => {};
  const result = spawnSync('taskset', ['-cp', cpuList, String(process.pid)], { stdio: 'ignore' });
  if (result.status !== 0) return () => {};
  return () => { spawnSync('taskset', ['-cp', originalList, String(process.pid)], { stdio: 'ignore' }); };
}

function startBackgroundLoad(count: number) {
  const loaders = Array.from({ length: count }, () => new Worker('while (true) {}', { eval: true }));
  return () => Promise.allSettled(loaders.map(worker => worker.terminate()));
}

async function startSharedServers(count: number) {
  setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const operator: Principal = { id: 'operator', role: 'admin', sessionKind: 'human' };
  const worker: Principal = { id: 'agent-a', role: 'worker', runtime: 'claude' };
  const coordinator: Principal = { id: 'executor-a', role: 'coordinator' };
  const store: Store = await withDatabase('master_ux_pane_load');
  await store.init();
  const engine = new Engine(store, 120, 'owner/project');
  engine.gitRunner = null;
  loopPanesRegistry(engine).observe({ configHome: null, session: null, host: 'host-1', running: true, master: 'w1:master' });
  const item = await lifecycle(engine, operator, { type: 'chore', title: 'Watch a worker', criteria: [{ id: 'AC-1', text: 'Proven', proofs: ['e2e:fixture'] }] }, { claim: worker });
  await engine.execute(coordinator, 'session', item.id, { id: 'worker-1', kind: 'implementation', runtime: 'claude', host: 'host-1', workspace: 'w1', agentName: 'work-claude',
    pane: 'w1:worker', attach: 'herdr pane attach w1:worker --workspace w1', subject: `${item.key}: Watch a worker`, state: 'running', observed: 'working', observedAt: new Date().toISOString() }, randomUUID());

  const principals = [
    { ...operator, token: 'test-human-operator' } as any,
    { id: 'watcher', role: 'reader', team: 'viewer', token: 'test-reader' } as any,
    { ...worker, token: 'test-worker' } as any,
    { ...coordinator, token: 'test-coordinator' } as any,
  ];

  interface Slot { site: string; url: string; close: () => Promise<void>; sockets: Set<Duplex>; stopBridge(): void; reset(logFile: string): Promise<void>; dropTerminals(): void }
  const slots: Slot[] = [];
  for (let index = 0; index < count; index++) {
    const site = await temporaryDirectory(`master-ux-load-s${index}`);
    const stateFile = join(site, 'master.daemon.json');
    await writeFile(stateFile, JSON.stringify(initialMaster()));
    let logFile = join(site, 'herdr-0.log');
    const http = server(engine, principals);
    const sockets = new Set<Duplex>();
    http.on('upgrade', (req, socket) => { if (req.url?.startsWith('/api/terminal?')) { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); } });
    const { url, close } = await listen(http);
    const readSession: SessionReader = async () => {
      const state = JSON.parse(await readFile(stateFile, 'utf8'));
      const master = state.master ?? {};
      return { account: master.account ?? null, runtime: master.runtime ?? null, pane: master.pane ?? null, state: master.pane ? (state.status ?? 'idle') : 'absent', since: master.startedAt ?? null };
    };
    const openStream = inProcessHerdrStream(stateFile, () => logFile);
    let bridgeStopping: AbortController | undefined;
    const startBridge = async () => {
      bridgeStopping?.abort();
      bridgeStopping = new AbortController();
      await new Promise<void>(done => bridgeTerminals(url, 'test-coordinator', bridgeStopping!.signal, done, readSession, undefined, 50, openStream));
    };
    await startBridge();
    slots.push({
      site, url, close, sockets,
      stopBridge: () => { bridgeStopping?.abort(); },
      dropTerminals: () => { for (const socket of sockets) socket.destroy(); },
      reset: async (nextLogFile: string) => {
        for (const socket of sockets) socket.destroy();
        logFile = nextLogFile;
        await startBridge();
      },
    });
  }

  const { url: controlUrl, close: closeControl } = await listen(async (req, res) => {
    const match = req.url?.match(/^\/slot\/(\d+)\/(reset|drop-terminals)$/);
    const slot = match ? slots[Number(match[1])] : undefined;
    if (!match || !slot || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (match[2] === 'drop-terminals') slot.dropTerminals();
    else await slot.reset(String(JSON.parse(raw).logFile));
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
  });

  return {
    config: JSON.stringify({ controlUrl, slots: slots.map(({ site, url }) => ({ site, url })) }),
    close: async () => {
      await closeControl();
      for (const slot of slots) {
        slot.stopBridge();
        slot.dropTerminals();
        await slot.close();
      }
      await store.close();
    },
  };
}

test('integration:master-page-ux-pane-change-under-load — pane changes and drop-terminals replace the terminal screen 20 of 20 times across 4 Playwright workers under load', async () => {
  await ensureDashboardBuilt(process.cwd());
  const shared = await startSharedServers(workers);
  // Bound the busy loops and Playwright workers to at most 4 cores (and at most half the machine's
  // cores) via taskset so sibling trial shards (e.g. browser-tests/) are not starved on compute hosts.
  const originalCpuList = currentCpuList();
  const allowedCpus = originalCpuList ? parseCpuList(originalCpuList) : [];
  const totalCpus = allowedCpus.length || availableParallelism();
  const coreCount = Math.min(workers, Math.max(1, Math.floor(totalCpus / 2)));
  const pinnedCpuList = allowedCpus.length ? allowedCpus.slice(0, coreCount).join(',') : null;
  const restoreAffinity = pinToCpus(pinnedCpuList, originalCpuList);
  let stopLoad: (() => Promise<unknown>) | undefined;
  try {
    stopLoad = startBackgroundLoad(coreCount);
    const finished = await runTests({
      browser: true,
      args: ['--config', 'tests/browser/playwright.config.ts', `--workers=${workers}`, 'master-page-ux-pane-change-under-load'],
      environment: {
        ...process.env,
        GRAPHYARD_BROWSER_DIST: resolve('dist'),
        GRAPHYARD_PLAYWRIGHT_NO_WEBSERVER: '1',
        MASTER_UX_SHARED_SERVERS: shared.config,
        MASTER_UX_REPEAT: '20',
      },
      stdio: 'pipe',
    });
    assert.equal(finished.code, 0, `pane-change under load failed; 20 of 20 must pass:\n${finished.stderr.slice(-4_000)}\n${finished.stdout.slice(-6_000)}`);
  } finally {
    await stopLoad?.();
    restoreAffinity();
    await shared.close();
  }
});
