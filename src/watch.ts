// GY-4349: lightweight entry for `mainworks watch` so supervising a worker does not load the full 2.6 MB CLI bundle.
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createContext, isConfirmedCoordinationRefusal, resolveWork, type CliContext } from './cli/context.js';
import { controlPlaneRestartWindowMs, restartTolerantApi, setupLine, supervise } from './session-watch.js';
import { setting } from './setting.js';

/** `watch GY-N EPOCH -- COMMAND`: supervise one worker process under its lease. */
export async function runWatch(context: CliContext) {
  const { id, args, api, base } = context; const epoch = Number(args[0]); const separator = args.indexOf('--');
  if (!id || !Number.isSafeInteger(epoch) || epoch <= 0 || separator < 0 || !args[separator + 1]) throw new Error('Usage: watch GY-N EPOCH -- command args');
  console.error(setupLine(id, epoch));
  // Every call the launch cannot do without rides out a control-plane restart (GY-1506): a
  // deploy answering 502s or "retry shortly" for a minute must not end the attempt before it starts.
  const setupUntil = performance.now() + controlPlaneRestartWindowMs;
  const setupApi = restartTolerantApi(api, () => setupUntil);
  const work = await resolveWork(setupApi, id);
  const workspace = work.workspaces.find((w: any) => w.epoch === epoch); const hostId = context.individualHostId();
  if (!workspace || workspace.host !== hostId || await realpath(process.cwd()) !== await realpath(workspace.path)) throw new Error('Run watch from the assigned workspace on its registered host');
  const workerStatus = await setupApi('status'); if (workerStatus.actor?.role !== 'worker') throw new Error('watch requires a worker credential; never pass operator or producer credentials to implementation processes');
  const watchToken = await context.individualToken();
  // Under both names, so a MAINWORKS_* value this shell carried never shadows the worker's own (GY-3573).
  const own = { URL: base, TOKEN: watchToken, CLI: await context.activeCliPath(), HOST_ID: hostId };
  for (const [name, value] of Object.entries(own)) process.env[`GRAPHYARD_${name}`] = process.env[`MAINWORKS_${name}`] = value;
  // `complete` ends the lease, so the renewal after a submission is refused by design: say
  // so before the supervisor stops the session, so the stop reads as the end of the attempt
  // rather than as a lost assignment. A direct single-attempt fetch surfaces connection errors
  // and 5xx immediately to `supervise()`, which owns the 5-minute unreachable retry loop (GY-3785).
  const renewUrl = `${base.replace(/\/+$/, '')}/api/work/${work.id}/heartbeat`;
  const renew = async () => {
    try {
      const response = await fetch(renewUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${watchToken}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify({ epoch }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await response.json();
      if (!response.ok) {
        const error = new Error(JSON.stringify(body));
        (error as any).confirmedRefusal = isConfirmedCoordinationRefusal(response.status, body);
        (error as any).status = response.status;
        throw error;
      }
      return body;
    } catch (error) {
      if (error instanceof Error && error.message.includes('ended when') && error.message.includes('was submitted')) console.error(`${work.key} epoch ${epoch} was submitted; its implementation lease has ended and the worker session is being stopped.`);
      throw error;
    }
  };
  // The agent leads its own process group inside the headless run's own scope (GY-3259), and its output goes to the run log.
  process.exitCode = await supervise(args[separator + 1], args.slice(separator + 2), epoch, renew, {
    detached: true,
    ...(setting('RUN_LOG') ? { log: setting('RUN_LOG') } : {}),
  });
}

async function main(argv = process.argv.slice(2)) {
  try { process.loadEnvFile(); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  const [command, id, ...args] = argv;
  const context = await createContext(command ?? 'watch', id, args, true);
  await runWatch(context);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = error.releaseHandover && setting('LAUNCHER') === '1' ? 75 : 1; });
}
