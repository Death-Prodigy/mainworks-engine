import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Store } from '../store.js';
import { waitForDatabase } from '../store/pools.js';
import { Engine } from '../engine.js';
import { demand } from '../model.js';
import { principalSchema, server } from './index.js';
import { buildIdentity } from '../protocol-version.js';
import { ProductionWatch, observationLine, productionProvider, startProductionWatch } from '../production-watch.js';
import { configuredGeneratedFiles } from '../generated-files.js';
import { generatedFilesVariable } from '../install/generated-files.js';
import { pruneReceipts, receiptPruneIntervalMs } from '../store/receipts.js';
import { compactLedger, configuredLedgerRetentionMs, ledgerCompactionIntervalMs, vacuumEvents } from '../store/compaction.js';
import { largestEventKindsIntervalMs, measureLargestEventKinds } from '../store/event-kind-sizes.js';
import { processControlPlaneJob } from './control-plane-observation.js';
import { setting } from '../setting.js';

/** Overrides for tests that start the process entry in-process; the deployment reads PORT and HOST. */
export interface MainOptions { port?: number; host?: string }

/** Process entry: configuration, migration, the HTTP server and the reconciliation tick. */
export async function main(options: MainOptions = {}) {
  try { process.loadEnvFile(); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  // An unparseable generated-files declaration refuses start-up with a clear message.
  const generatedFiles = configuredGeneratedFiles();
  const credentials = principalSchema.parse(JSON.parse(setting('PRINCIPALS') ?? '[]'));
  demand(new Set(credentials.map(p => p.id)).size === credentials.length && new Set(credentials.map(p => p.token)).size === credentials.length, 'Principal IDs and tokens must be unique');
  // The pool and the observation workers are sized together (GY-1114): workers at most half the pool.
  const capacity = observationCapacity();
  const store = new Store(process.env.DATABASE_URL ?? 'postgres://graphyard:graphyard@localhost:5438/graphyard', { max: capacity.poolMax });
  const startedAt = Date.now(); const mark = (step: string) => console.log(`startup ${step} at ${Date.now() - startedAt} ms`);
  mark('database'); await waitForDatabase(store.pool);
  mark('store.init'); await store.init(); mark('store.init done');
  const engine = new Engine(store);
  engine.reconcileBatchMs = reconcileBatchMs(setting('RECONCILE_BATCH_MS'));
  // The configured roster is the one this installation runs with: an over-limit roster starts with a warning.
  const knownPrincipals = credentials.map(credential => credential.id);
  const build = buildIdentity();
  // Railway's API when a Railway token is set; GitHub deployments are no longer read (GY-2010).
  const provider = productionProvider(process.env, fetch);
  const production = new ProductionWatch(store, { provider, build, baseBranch: process.env.GITHUB_BASE_BRANCH ?? 'main' });
  const http = server(engine, credentials, { knownPrincipals, production });
  // The deployed-variables record the status route reports gains the generated-files variable the
  // installers set beside GRAPHYARD_PRINCIPALS, so master status can compare what the deployment
  // runs with against the managed repository's manifest and name the command that fixes it.
  http.services.delegationLimits.deployed[generatedFilesVariable] = setting('GENERATED_FILES') ?? null;
  for (const line of http.services.delegationLimits.attention) console.error(`Delegation limits: ${line}`);
  console.log(`Generated files: ${generatedFiles.length ? generatedFiles.join(', ') : 'none declared'}`);
  console.log(`Build ${build.commit ?? 'commit unknown'} (merge protocol ${build.protocol}); ${observationLine(provider, build)}`);

  const { validation, delivery } = http.services;

  // Serve liveness while loading production state; mutations wait for readiness.
  let ready = false, validating = false, prepared = false, closing = false;
  let watching: ReturnType<typeof startProductionWatch> | null = null;
  let observing: ReturnType<typeof startObservationWorkers> | null = null;
  const services: typeof http.services & { readiness?: boolean } = http.services;
  services.readiness = false;
  const runStartup = async () => {
    if (ready || validating || closing) return;
    validating = true;
    const task = (async () => {
      try {
        if (!prepared) {
          mark('production.load'); await production.load().catch(error => { if (!closing) console.error('production incidents could not be loaded', error instanceof Error ? error.message : 'unknown'); });
          if (closing) return;
          prepared = true;
        }
        if (closing) return;
        mark('startup done');
        if (closing) return;
        ready = true; services.readiness = true;
        startBackground();
      } catch (error) {
        if (!closing) console.error('startup initialization failed; the reconciliation tick retries it', error instanceof Error ? error.message : 'unknown');
      } finally {
        validating = false;
      }
    })();
    await task;
  };
  const startBackground = () => {
    if (closing) return;
    // The production watch runs beside the tick, never in it: a deploy used to hold the tick for
    // minutes while it re-compared every delivery (GY-186), and observations and merges stalled behind it.
    // Incidents it raises land in the ledger and in /api/status, and are announced here once each.
    watching = startProductionWatch(production, {
      announce: incident => console.error(`Deployment incident ${incident.key} (${incident.status}): ${incident.reason}`),
      failed: error => console.error('production watch failed', error instanceof Error ? error.message : 'unknown'),
    });
    // The observation workers run beside the tick, never in it: a queue of due jobs is drained at
    // the concurrency the installation sets, whatever the rest of the tick is doing (GY-492). The
    // recorded merger picks each claim's backend: the checkout while the control plane merges, else GitHub (GY-1675).
    observing = startObservationWorkers(engine, capacity.concurrency);
    console.log(`Observation workers: ${observing?.concurrency ?? 0} (database pool ${capacity.poolMax})`);
  };
  const [handle] = http.listeners('request') as ((req: IncomingMessage, res: ServerResponse) => void)[];
  http.removeAllListeners('request');
  http.on('request', (req: IncomingMessage, res: ServerResponse) => {
    if (!ready && refusedBeforeReady(req.method, req.url)) {
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '5' });
      res.end(JSON.stringify({ error: 'Startup initialization has not completed; retry shortly', retryable: true }));
      return;
    }
    // GY-4001: the board is not read before startup completes, so no reader takes an unloaded board for a stall.
    if (!ready && req.method === 'GET' && new URL(req.url ?? '/', 'http://localhost').pathname === '/api/work-snapshot') {
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '5' });
      res.end(JSON.stringify({ error: 'Startup initialization has not completed; retry shortly', retryable: true, starting: true }));
      return;
    }
    handle(req, res);
  });
  let receiptsPrunedAt = 0, ledgerCompactedAt = 0, eventKindsMeasuredAt = 0, eventsVacuumed = false;
  const stopPlaneBeat = await engine.startPlaneBeat(); // the gap since the previous process ticked is on the record before the first heartbeat is answered (GY-1791)
  const reconciliation = startReconciliation(async step => {
    if (!ready) { await step('startup', () => runStartup()); if (!ready) return; }
    // The delivery sweep is bounded per tick and resumes from its persisted cursor, so a
    // backlog of observations drains across ticks without ever skipping one.
    await step('engine.reconcile', () => engine.reconcile()); await step('delivery.sweep', () => delivery.sweep());
    // Bounded, on the pool, never under the coordination lock: receipts past the replay window go.
    if (Date.now() - receiptsPrunedAt >= receiptPruneIntervalMs) { receiptsPrunedAt = Date.now(); await step('pruneReceipts', () => pruneReceipts(store.pool).catch(error => { console.error('receipt pruning failed', error instanceof Error ? error.message : 'unknown'); return 0; })); }
    // GY-4408: record the five largest event kinds by bytes, rows and oldest row age, at most hourly.
    if (Date.now() - eventKindsMeasuredAt >= largestEventKindsIntervalMs) { eventKindsMeasuredAt = Date.now(); await step('measureLargestEventKinds', () => measureLargestEventKinds(store.pool).catch(error => { console.error('event-kind measurement failed', error instanceof Error ? error.message : 'unknown'); return null; })); }
    // GY-4491: once after each start, the bounded online vacuum returns what earlier rounds deleted below their vacuum thresholds.
    if (!eventsVacuumed) { eventsVacuumed = true; await step('vacuumEvents', () => vacuumEvents(store.pool)); }
    // Routine ledger rows past the retention window go in bounded, audited batches (store/compaction.ts); the run
    // also expires the week-old registry kinds (GY-4005) and records what it removed for /healthz (GY-4080).
    if (Date.now() - ledgerCompactedAt >= ledgerCompactionIntervalMs) { ledgerCompactedAt = Date.now(); await step('compactLedger', () => compactLedger(store.pool, { retentionMs: configuredLedgerRetentionMs() }).catch(error => { console.error('ledger compaction failed', error instanceof Error ? error.message : 'unknown'); return null; })); }
  }, 2000);
  http.listen(options.port ?? Number(process.env.PORT ?? 4310), options.host ?? process.env.HOST ?? '127.0.0.1', () => console.log(`Mainworks listening on port ${(http.address() as AddressInfo).port}`));
  await once(http, 'listening');
  // GY-3486: the serve socket tailscaled proxies the tailnet to; up serves it once it exists, else the TCP port as before.
  const socketPath = setting('SERVE_SOCKET');
  const served = socketPath ? await http.serveSocket(socketPath).catch(error => { console.error(`The serve socket ${socketPath} could not be opened (${error instanceof Error ? error.message : 'unknown'}); the tailnet reaches the TCP port`); return null; }) : null;
  void runStartup();

  const close = async () => {
    closing = true;
    ready = false;
    services.readiness = false;
    reconciliation.stop(); stopPlaneBeat(); watching?.stop(); watching = null; await observing?.stop(); observing = null;
    process.off('SIGTERM', shutdown); process.off('SIGINT', shutdown);
    served?.close();
    await new Promise<void>(resolve => http.close(() => resolve()));
    await store.close();
  };
  const shutdown = () => { void close().then(() => process.exit(0)); setTimeout(() => process.exit(1), 10_000).unref(); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  return { http, store, validation, runStartup, isReady: () => ready, close };
}

/**
 * Whether a request is refused while startup initialization runs (GY-1127): every mutation under /api
 * except a work lease heartbeat, which reads no validation state and would otherwise lapse leases
 * for the whole startup window. Reads stay open, and /healthz answers liveness throughout.
 */
export function refusedBeforeReady(method = 'GET', url = '/'): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  const path = new URL(url, 'http://localhost').pathname;
  return path.startsWith('/api/') && !/^\/api\/work\/[^/]+\/heartbeat$/.test(path);
}

export type ReconciliationStep = <T>(name: string, run: () => Promise<T>) => Promise<T>;

/**
 * The database pool and the observation workers, configured together (GY-492, GY-1114):
 * `GRAPHYARD_DATABASE_POOL_SIZE` connections (default 16) and `GRAPHYARD_OBSERVATION_CONCURRENCY`
 * workers (default 8), never more than half the pool — the background share; a worker beyond it
 * only queues on a connection the API and the tick need. Naming only the workers grows the pool to
 * fit them; naming the pool caps the workers at half of it. The default keeps the merge and review
 * bands inside their freshness bounds at 100 open items (tests/observation-capacity.test.ts), and
 * every worker waits for the one shared pace before it claims (GY-567), so extra workers raise
 * throughput only as far as GitHub's budget to the reset allows.
 */
export const defaultDatabasePoolSize = 16, defaultObservationConcurrency = 8;
export function observationCapacity(env: Record<string, string | undefined> = process.env) {
  const count = (value: string | undefined) => { const parsed = Number(value); return value && Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : null; };
  const workers = count(setting('OBSERVATION_CONCURRENCY', env)), pool = count(setting('DATABASE_POOL_SIZE', env));
  const poolMax = Math.max(2, pool ?? Math.max(defaultDatabasePoolSize, 2 * (workers ?? 0)));
  return { poolMax, concurrency: Math.max(1, Math.min(workers ?? defaultObservationConcurrency, Math.floor(poolMax / 2))) };
}
/** The worker count for a pool of `poolMax` connections, from the environment's configured workers. */
export const observationConcurrency = (poolMax = defaultDatabasePoolSize) => observationCapacity({ GRAPHYARD_OBSERVATION_CONCURRENCY: setting('OBSERVATION_CONCURRENCY'), GRAPHYARD_DATABASE_POOL_SIZE: String(poolMax) }).concurrency;

/**
 * The observation workers (GY-492): `concurrency` long-lived loops beside the reconciliation tick,
 * as the production watch is. Each claims one due job at a time — SKIP LOCKED in `takeJob` means
 * two workers never hold the same job — processes it, and looks for the next at once, waiting
 * `idleMs` only when nothing is due. The tick's four-jobs-per-tick batch used to serialise behind
 * its slowest job, so a queue thirty entries deep left the merge-queue head minutes without an
 * observation; workers that keep claiming while jobs are due are what drains a backlog and keeps
 * the head observed at its twenty-second cadence.
 *
 * Every head is observed from the checkout (the control plane is the only merge writer), and GitHub
 * is not asked.
 */
export async function observationWorkers(engine: Engine, concurrency: number, stopped: () => boolean = () => false, idleMs = 1000, signal?: AbortSignal): Promise<void> {
  // A stop ends the idle wait at once (GY-4015): each server close used to wait out up to a second here.
  const idle = (ms: number) => sleep(ms, undefined, { signal }).catch(() => {});
  const worker = async () => {
    while (!stopped()) {
      let claimed = false;
      try { claimed = await processControlPlaneJob(engine); }
      catch (error) { console.error('observation worker job failed', error instanceof Error ? error.message : 'unknown'); }
      if (!claimed) await idle(idleMs);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.floor(concurrency)) }, worker));
}

/** Start the observation workers for the process's lifetime; `stop` resolves once each has finished its current job. */
export function startObservationWorkers(engine: Engine, concurrency = observationConcurrency(engine.store.pool.options.max)) {
  let stopped = false;
  const stopping = new AbortController();
  const done = observationWorkers(engine, concurrency, () => stopped, undefined, stopping.signal)
    .catch(error => console.error('observation workers stopped', error instanceof Error ? error.message : 'unknown'));
  return { concurrency, stop: () => { stopped = true; stopping.abort(); return done; } };
}

/**
 * The serial reconciliation tick: one run at a time every `intervalMs`, each named step timed, and a
 * tick that never finishes reported with the step it is stuck in. Anything that may wait on a slow
 * provider for minutes (the production watch) runs on its own timer instead of as a step here.
 */
export function startReconciliation(tick: (step: ReconciliationStep) => Promise<void>, intervalMs = 2000) {
  let running = false, tickStartedAt = 0, stallReportedAt = 0, tickStep = 'idle';
  const timer = setInterval(async () => {
    if (running) {
      // A tick that never finishes stops every later one, so name the step it is stuck in.
      if (Date.now() - tickStartedAt > 60_000 && Date.now() - stallReportedAt > 60_000) { stallReportedAt = Date.now(); console.error(`reconciliation tick stuck ${Math.round((Date.now() - tickStartedAt) / 1000)}s in ${tickStep}`); }
      return;
    }
    running = true; tickStartedAt = Date.now();
    const step: ReconciliationStep = async (name, run) => { tickStep = name; const started = Date.now(); try { return await run(); } finally { if (Date.now() - started > 10_000) console.error(`reconciliation step ${name} took ${Date.now() - started} ms`); } };
    try { await tick(step); }
    catch (error) { console.error('reconciliation failed', error instanceof Error ? error.message : 'unknown'); }
    finally { running = false; tickStep = 'idle'; }
  }, intervalMs);
  return { stop: () => clearInterval(timer) };
}

/**
 * How long one reconcile batch may run before it yields (default 250 ms). Each batch re-reads the
 * fleet (GY-392), so a large installation reads less with longer batches, at the cost of a lease
 * renewal waiting up to one batch. Bounded to 100..5000 ms; anything else keeps the default.
 */
export function reconcileBatchMs(value: string | undefined, fallback = 250): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 100 && parsed <= 5000 ? parsed : fallback;
}
