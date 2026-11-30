import { realpath, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConnection, hostIdSchema } from '../repository-setup.js';
import { readCredentialFile } from '../private-file.js';
import { cliRelease, recordedCommit, releaseIdentityPath } from '../release.js';
import { shellQuote } from '../shell-quote.js';
import { cliCommit } from '../protocol-version.js';
import { verificationRequest } from './verification-request.js';
import { setting } from '../setting.js';

/** How long one CLI request waits (2026-09-27: the full work snapshot reached 19 MB and ~31 s, so a 30 s bound failed every read of it, including workers' sync and complete; GY-864 bounds those reads). */
export const cliRequestTimeoutMs = 120_000;
/** Test seam (GY-3856): override the per-request bound when explicitly set to a positive number of milliseconds. */
function resolvedCliRequestTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const override = Number(setting('CLI_REQUEST_TIMEOUT_MS', env));
  return Number.isFinite(override) && override > 0 ? override : cliRequestTimeoutMs;
}
/** How long the per-invocation release probe waits for /healthz before the invocation proceeds unread: an unreachable or slow health endpoint is not evidence of skew (GY-1960). */
const releaseProbeTimeoutMs = 5_000;
const commitPattern = /^[0-9a-f]{40}$/i;

/** The refusal a CLI and a server at different releases name: both releases, and the remedy (GY-1960). */
export const versionSkewMessage = (cliRelease: string, serverRelease: string) => `CLI ${cliRelease} and server ${serverRelease} differ: run mainworks upgrade`;

/**
 * The commands a working attempt runs under its lease (GY-2978). A deploy moves the CLI checkout
 * before the server on installs watched at an older Mainworks, and every other command refuses a
 * commit difference by name; these proceed instead with a one-line warning, because the wire
 * protocol is checked by the server's own request validation, so a stopped heartbeat, claim,
 * complete, blocked or defer loses an attempt to nothing but the skew.
 */
const leaseCommands = new Set(['heartbeat', 'claim', 'complete', 'blocked', 'defer']);

/** What each side of a CLI request runs: the stamped release version, and the commit an unreleased build runs. */
export interface ReleaseIdentity { version: string; released: boolean; commit: string | null; unreadable?: string }

/** GY-3317: the refusal of a CLI that can read no release of its own: the file it looked for, and the command that records it. */
const unreadableReleaseMessage = (root: string) => {
  const file = releaseIdentityPath(root);
  return `This CLI cannot read its own release: ${root} is no readable Git checkout and ${file} is missing or invalid; repair it with: ${shellQuote(process.execPath)} ${shellQuote(join(root, 'bin', 'graphyard.mjs'))} upgrade --repair-identity`;
};

/**
 * Why this CLI refuses its server, or null. A server that names no release says nothing about
 * skew, so the invocation proceeds as before — that is what keeps a stub, an old plane, or a
 * probe that timed out from refusing anything. A released CLI (a stamped build, or a checkout on
 * a dated tag) compares versions: equal versions behave as today. An unreleased build compares the commit it
 * runs against the server's, falling back to versions when either commit is unknown; the loop's
 * own exchange keeps its separate MERGE_PROTOCOL check (src/protocol-version.ts).
 */
export function releaseSkew(cli: ReleaseIdentity, server: { version?: unknown; commit?: unknown } | null): string | null {
  if (!server) return null;
  const serverVersion = typeof server.version === 'string' && server.version.trim() ? server.version.trim() : null;
  if (!serverVersion) return null;
  if (!cli.released) {
    const raw = typeof server.commit === 'string' ? server.commit.trim().toLowerCase() : null;
    const serverCommit = raw && commitPattern.test(raw) ? raw : null;
    if (cli.commit && serverCommit) return cli.commit === serverCommit ? null : versionSkewMessage(`commit ${cli.commit}`, `commit ${serverCommit}`);
  }
  if (cli.version === serverVersion) return null;
  return !cli.released && cli.unreadable ? cli.unreadable : versionSkewMessage(cli.version, serverVersion);
}

/** This CLI's own release: the same release `mainworks version` reports and /healthz serves (src/release.ts cliRelease), so both sides compare like with like. Its commit is the checkout this file runs from — Git's reading, else the commit every checkout move records (GY-3569), never an older revision. */
const thisRelease = (): ReleaseIdentity => {
  const release = cliRelease(), root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const commit = cliCommit(root) ?? recordedCommit(root) ?? (commitPattern.test(release.revision) ? release.revision.toLowerCase() : null);
  return { version: release.version, released: release.released, commit, unreadable: commit ? undefined : unreadableReleaseMessage(root) };
};

/** The release /healthz serves — no credential needed — or null when it cannot be read or names none. */
const readServerRelease = async (base: string): Promise<{ version?: unknown; commit?: unknown } | null> => {
  try {
    const response = await fetch(`${base.replace(/\/+$/, '')}/healthz`, { signal: AbortSignal.timeout(releaseProbeTimeoutMs) });
    if (!response.ok) return null;
    const body = await response.json();
    return body && typeof body === 'object' ? body : null;
  } catch { return null; }
};

type Connection = Awaited<ReturnType<typeof loadConnection>>;

/**
 * What every command module receives: the parsed invocation, the resolved server and
 * credential, and the authenticated request helper. Command modules never read
 * `process.argv` or the connection file themselves.
 */
export interface CliContext {
  /** The command word, its first positional, and everything after it. */
  command: string; id: string | undefined; args: string[];
  /** Every argument after the command word, for commands that parse their own flags. */
  rest: string[];
  /** The Mainworks origin this invocation talks to. */
  base: string;
  /** The repository's connection file, or null for commands that must never read it. */
  connection: Connection | null;
  /** Authenticated request against `base`; GET without a body, POST with one. */
  api(path: string, data?: unknown, requestId?: string): Promise<any>;
  print(value: unknown): void;
  individualToken(): Promise<string | undefined>;
  individualHostId(): string;
  activeCliPath(): Promise<string>;
  /** GRAPHYARD_REPOSITORY_ROOT when set, else the Git toplevel of the current working directory. */
  repositoryRoot(): string;
}

export const cliPath = fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url));

/**
 * Resolve the connection and credential for one invocation. The master and the host
 * attestor never use the repository's connection file: each has a credential of its own,
 * read-only and named by its own configuration, precisely so the identity that invokes it
 * cannot choose which credential, or which server, it verifies against.
 */
export async function createContext(command: string, id: string | undefined, args: string[], readsConnection: boolean): Promise<CliContext> {
  let connection: Connection = null;
  if (readsConnection) try { connection = await loadConnection(process.cwd()); } catch { console.error('Invalid or insecure Mainworks connection file. Inspect local configuration; credential values are omitted.'); process.exit(1); }
  const base = setting('URL') ?? connection?.url ?? 'http://127.0.0.1:4310';
  let savedToken: string | undefined;
  try { if (connection && new URL(base).origin === connection.url) savedToken = connection.token; } catch { /* request validation reports an invalid URL */ }
  let resolvedToken: string | undefined; let tokenResolved = false;
  let ownRelease: ReleaseIdentity | null = null;
  let releaseProbe: Promise<{ version?: unknown; commit?: unknown } | null> | null = null;
  // GY-2978: the skew is judged once per invocation: a lease command prints its warning once, and a
  // refused one throws the same refusal whichever call of the invocation reaches the check first.
  let releaseCheck: Promise<void> | null = null;
  const checkRelease = () => releaseCheck ??= (async () => {
    // GY-1960: once per invocation the CLI reads the release /healthz serves and refuses a skewed
    // pair by name, instead of sending a request the server's schemas answer as a bare 400.
    // GY-2978: a lease command proceeds through the skew with a warning; every other command refuses.
    ownRelease ??= thisRelease();
    const skew = releaseSkew(ownRelease, await (releaseProbe ??= readServerRelease(base)));
    if (skew) {
      if (leaseCommands.has(command)) console.error(`${skew}; the ${command} proceeds`);
      else throw Object.assign(new Error(skew), { releaseHandover: true });
    }
  })();
  const individualToken = async () => {
    if (!tokenResolved) {
      resolvedToken = setting('TOKEN_FILE') ? await readCredentialFile(resolve(setting('TOKEN_FILE')!)) : setting('TOKEN') ?? savedToken;
      tokenResolved = true;
    }
    return resolvedToken;
  };
  const api = async (path: string, data?: unknown, requestId = setting('REQUEST_ID') ?? randomUUID()) => {
    await checkRelease();
    const token = await individualToken();
    if (!token) throw new Error('Set GRAPHYARD_TOKEN to your individual credential');
    const url = `${base}/api/${path}`;
    const request = { method: data === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': requestId }, body: data === undefined ? undefined : JSON.stringify(data) };
    const deadline = Date.now() + 60_000;
    let response: Response;
    let retrying = false;
    const longRunning = path.endsWith('/worker-verification') || path.endsWith('/ask');
    for (;;) {
      try {
        response = longRunning
          ? await verificationRequest(url, request)
          : await fetch(url, { ...request, signal: AbortSignal.timeout(retrying ? Math.max(1, deadline - Date.now()) : resolvedCliRequestTimeoutMs()) });
        break;
      } catch (error) {
        // Only a failed connection is replayed, with the original body and idempotency key.
        // HTTP responses and body-reading failures never enter this retry loop.
        if (!(error instanceof TypeError && error.message === 'fetch failed')) {
          if (retrying && Date.now() >= deadline && !longRunning) throw new Error(`Control plane unreachable at ${url} after 60 seconds`, { cause: error });
          throw error;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`Control plane unreachable at ${url} after 60 seconds`, { cause: error });
        await delay(Math.min(1_000, remaining));
        if (Date.now() >= deadline) throw new Error(`Control plane unreachable at ${url} after 60 seconds`, { cause: error });
        retrying = true;
      }
    }
    const body = await response.json();
    if (!response.ok) {
      // 'Invalid input' is what a request this server's schema predates reads as. When the server
      // answers at a release other than this CLI's — including one it moved to after the read
      // above — that answer is the skew, and it is named as the skew instead.
      if (response.status === 400 && body && typeof body === 'object' && (body as any).error === 'Invalid input') {
        const skewNow = releaseSkew(ownRelease ??= thisRelease(), await readServerRelease(base));
        if (skewNow) { const named: any = new Error(skewNow); named.status = 400; throw named; }
      }
      const error = new Error(JSON.stringify(body)); (error as any).confirmedRefusal = isConfirmedCoordinationRefusal(response.status, body); (error as any).status = response.status; throw error;
    }
    return body;
  };
  return {
    command, id, args, rest: process.argv.slice(3), base, connection, api,
    print: value => console.log(JSON.stringify(value, null, 2)),
    individualToken,
    individualHostId: () => hostIdSchema.parse(setting('HOST_ID') ?? connection?.hostId ?? hostname()),
    activeCliPath: async () => {
      const selected = setting('CLI') ?? cliPath;
      if (!selected.trim()) throw new Error('GRAPHYARD_CLI must name an existing launcher');
      try {
        const path = await realpath(resolve(selected));
        if (!(await stat(path)).isFile()) throw new Error();
        return path;
      } catch { throw new Error('The active Mainworks CLI launcher is unavailable; select an existing launcher'); }
    },
    // GY-866: a session started in its own checkout is handed the coordinator's root by its launch.
    repositoryRoot: () => setting('REPOSITORY_ROOT')?.trim() ? resolve(setting('REPOSITORY_ROOT')!) : execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(),
  };
}

/**
 * The checkout a command runs in. GY-3344: outside one, a reporter's credential (another install's
 * Master) is told plainly that the command is not its own, instead of git's "not a git repository".
 */
export async function checkoutRoot(context: CliContext, command: string) {
  try { return context.repositoryRoot(); } catch (error) {
    const actor = await context.api('status').then(status => status?.actor, () => null);
    if (actor?.role === 'reporter') throw new Error(`Reporter ${actor.id} may only file items, message this install's Master and read back its own items and the Master's replies; ${command} is none of those`);
    throw error;
  }
}

/** Read the whole of stdin as one credential, refusing oversized input before it is kept. */
export async function readSecretFromStdin(limit: number, tooLarge = 'Token input is too large') {
  let input = ''; for await (const chunk of process.stdin) { input += chunk; if (input.length > limit) throw new Error(tooLarge); }
  return input.trim();
}

/**
 * The one item a command names, by id or display key, read alone through `GET /api/work/:id`
 * (GY-1377): never the whole fleet, whose download a heartbeat would repeat on every renewal.
 * An absent id or a 404 is the same refusal the fleet lookup gave.
 */
export async function resolveWork(api: CliContext['api'], id: string | undefined): Promise<any> {
  if (!id) throw new Error(`Unknown work item ${id}`);
  try { return await api(`work/${encodeURIComponent(id)}`); } catch (error: any) {
    if (error?.status === 404) throw new Error(`Unknown work item ${id}`);
    throw error;
  }
}

/** Whether a refusal is the control plane's own considered answer (a 4xx with a stated error), never a transient failure. */
export function isConfirmedCoordinationRefusal(status: number, body: unknown) {
  if (status < 400 || status >= 500 || status === 408 || status === 429 || !body || typeof body !== 'object') return false;
  const error = (body as { error?: unknown }).error;
  return typeof error === 'string' && error.length > 0
    || !!error && typeof error === 'object'
      && typeof (error as { code?: unknown }).code === 'string' && (error as { code: string }).code.length > 0
      && typeof (error as { message?: unknown }).message === 'string' && (error as { message: string }).message.length > 0;
}
