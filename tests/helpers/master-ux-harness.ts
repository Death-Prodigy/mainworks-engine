import { appendFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import type { TerminalStream, terminalStream } from '../../src/master/terminal-session.js';
import { cgroupBrowserWorkers } from './run-tests.js';

const thousandLines = Array.from({ length: 1000 }, (_, i) => `earlier line ${String(i).padStart(4, '0')}\n`).join('');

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
 * In-process equivalent of fixtures/herdr-terminal-stub/herdr.cjs (GY-3856): produces the exact
 * same scrollback, session headers, live frames, resize and input echo/logging without spawning
 * ~240 Node.js subprocesses across 40 test runs under trial CPU contention, and tracks active
 * streams so slot.reset() ends them synchronously before switching logFile (GY-4264).
 */
export function createInProcessHerdrStream(stateFile: string, getLogFile: () => string): {
  open: typeof terminalStream;
  endAll: () => Promise<void>;
} {
  const active = new Set<TerminalStream>();
  const open: typeof terminalStream = (request, handlers, session, _instance, refreshMs = 1_000): TerminalStream => {
    let stopped = false, previous = '', pane: string | null | undefined, activePane: string | null = null;
    let cols = Number(request.cols) || 80, rows = Number(request.rows) || 24;
    const mode = request.control ? 'control' : 'observe';
    const pendingInput: unknown[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const log = (entry: unknown) => { const file = getLogFile(); if (file) appendFileSync(file, `${JSON.stringify(entry)}\n`); };
    const emit = (value: unknown) => { if (!stopped) handlers.line(JSON.stringify(value)); };
    const frame = (text: string) => emit({ type: 'terminal.frame', seq: 0, encoding: 'ansi', width: cols, height: rows, full: false, bytes: Buffer.from(text).toString('base64') });
    const readState = async () => { try { return JSON.parse(await readFile(stateFile, 'utf8')); } catch { return {}; } };
    const handleCommand = (command: any) => {
      if (!activePane || stopped) return;
      log({ mode, pane: activePane, command });
      if (command.type === 'terminal.input') frame(String(command.text).replace(/\r/g, '\r\n'));
      if (command.type === 'terminal.resize' && mode !== 'observe') { cols = Number(command.cols); rows = Number(command.rows); log({ pane: activePane, size: { cols, rows } }); }
      if (command.type === 'terminal.release') { stopped = true; clearTimeout(timer); }
    };
    const refresh = async () => {
      try {
        const current = request.master && session ? await session() : { pane: request.pane, account: null, runtime: null, state: request.pane ? 'unknown' : 'absent' };
        if (stopped) return;
        const serialized = JSON.stringify(current);
        if (serialized !== previous) { emit({ type: previous ? 'session' : 'hello', session: current, pane: current.pane, mode }); previous = serialized; }
        if (pane !== current.pane) {
          pendingInput.length = 0;
          if (activePane) { log({ mode, pane: activePane, detached: true }); activePane = null; }
          pane = current.pane;
          if (pane) {
            const state = await readState();
            if (stopped) return;
            log({ args: ['pane', 'read', pane, '--source', 'recent', '--lines', '1000', '--ansi'] });
            emit({ type: 'scrollback', data: state.gap ? `${thousandLines}${state.gap}\r\n` : thousandLines });
            activePane = pane;
            log({ args: ['terminal', 'session', mode, pane, '--cols', String(cols), '--rows', String(rows)] });
            const master = state.master ?? { account: 'master-agent', runtime: 'claude', agentName: 'master' };
            emit({ type: 'session', session: { pane, account: master.account ?? null, runtime: master.runtime ?? null, state: state.status ?? 'working', since: state.since ?? null } });
            frame(`\x1b[?2004hscreen of ${pane}\r\n`);
            for (const command of pendingInput.splice(0)) handleCommand(command);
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
