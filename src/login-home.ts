// Concern: GY-4086 — one machine as the login home. Factories on other Lead machines ask it over
// the tailnet for an account's login for one session, through the same file handover remote sessions
// use; refreshed tokens go back only to the login home, under one refresh lease per account.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import type { ChildRun } from './child-runner.js';
import { readHosts, shareHostKeySigned, sshEd25519PublicKeyPattern, type ClusterJoinResult } from './hosts.js';
import { loginFiles } from './remote-session.js';

// Only resumable runtime state travels with a work item; login files stay under the account lease.
export const conversationPaths = ['projects', 'sessions', 'archived_sessions', 'session_index.jsonl', 'opencode/storage', 'opencode/opencode.db', 'opencode/opencode.db-wal', 'opencode/opencode.db-shm'];
const conversationPath = (name: string) => !name.split('/').some(part => part === '..' || part === '.' || !part)
  && conversationPaths.some(root => name === root || name.startsWith(`${root}/`));
const conversationHome = (home: string, conversation: string) => join(home, '.mainworks-conversations', createHash('sha256').update(conversation).digest('hex'));

export function readConversationFiles(home: string): Record<string, string> {
  const files: Record<string, string> = {};
  const visit = (name: string) => {
    const path = join(home, name), stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory()) for (const child of readdirSync(path)) visit(`${name}/${child}`);
    else if (stat?.isFile()) files[name] = readFileSync(path).toString('base64');
  };
  for (const name of conversationPaths) visit(name);
  return files;
}

function writePrivateFile(path: string, base64: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const staged = `${path}.mainworks-${randomUUID()}`;
  writeFileSync(staged, Buffer.from(base64, 'base64'), { mode: 0o600 });
  renameSync(staged, path);
}

export class LoginHomeUnreachableError extends Error {
  constructor(readonly host: string, detail?: string) {
    super(`login home unreachable (${host})${detail ? `: ${detail}` : ''}`);
  }
}

/** Default 0600 bearer token file shared between the login home and linked Lead machines. */
export const defaultLoginHomeTokenFile = (home = homedir()) => {
  const preferred = join(home, '.config', 'mainworks', 'login-home.token');
  const legacy = join(home, '.config', 'graphyard', 'login-home.token');
  return !existsSync(preferred) && existsSync(legacy) ? legacy : preferred;
};

/** Create a 0600 random bearer token file when absent, or read the existing token. */
export function ensureLoginHomeTokenFile(file = defaultLoginHomeTokenFile()): { path: string; token: string; created: boolean } {
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
    return { path: file, token: readFileSync(file, 'utf8').trim(), created: true };
  }
  return { path: file, token: readFileSync(file, 'utf8').trim(), created: false };
}

/** Standard agent login directories on a host, filtered to those that exist (or ~/.coding_agents). */
export function defaultLoginHomeDirs(home = homedir()): string[] {
  const candidates = [
    join(home, '.coding_agents'),
    join(home, '.claude'),
    join(home, '.codex'),
    join(home, '.config', 'opencode'),
    join(home, '.cursor'),
    join(home, '.pi'),
    join(home, '.agy'),
    join(home, '.muse'),
  ];
  const existing = candidates.filter(dir => existsSync(dir));
  return existing.length ? existing : [candidates[0]!];
}

/** Systemd user unit for a persistent login-home service across reboots. */
export function loginHomeUnitContent(options: { execPath: string; cliPath: string; host: string; tokenFile: string; homes: string[]; bind: string; port: number }): string {
  const quote = (word: string) => /[\s"'\\]/.test(word) ? JSON.stringify(word) : word;
  const cmd = [
    options.execPath,
    options.cliPath,
    'host', 'login-home', 'serve',
    '--host', options.host,
    '--token-file', options.tokenFile,
    ...options.homes.flatMap(dir => ['--home', dir]),
    '--bind', options.bind,
    '--port', String(options.port),
  ].map(quote).join(' ');
  return `[Unit]
Description=Mainworks login-home service (${options.host})
After=network-online.target

[Service]
Type=simple
ExecStart=${cmd}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

/**
 * Strip refresh tokens from JSON login files handed to sessions that do not hold the account's
 * refresh lease: those sessions keep the current access token so they can run, while only the
 * single lease holder can refresh and rotate tokens on the login home.
 */
export function stripRefreshTokens(data: Buffer, fileName: string): Buffer {
  if (!fileName.endsWith('.json')) return data;
  let parsed: unknown;
  try { parsed = JSON.parse(data.toString('utf8')); } catch { return data; }
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (!value || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    const hasAccess = 'access' in record || 'accessToken' in record || 'access_token' in record || 'token' in record;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      if (/^refresh_?token$/i.test(key)) continue;
      if (key === 'refresh' && typeof entry === 'string' && hasAccess) continue;
      out[key] = strip(entry);
    }
    return out;
  };
  return Buffer.from(JSON.stringify(strip(parsed)));
}

export interface LendRequest {
  conversation?: string;
  account: string;
  home: string;
  sessionId: string;
  holder: string;
  factory?: string;
  ttlMs?: number;
}

export interface LendResponse {
  conversationFiles?: Record<string, string>;
  ok: true;
  account: string;
  home: string;
  files: Record<string, string>;
  canRefresh: boolean;
  leaseId: string | null;
  expiresAt: string | null;
}

export interface ReturnRequest {
  conversation?: string;
  conversationFiles?: Record<string, string>;
  account: string;
  home: string;
  leaseId: string;
  files: Record<string, string>;
}

export interface ReturnResponse {
  ok: true;
  accepted: boolean;
  written: string[];
  reason?: string;
}

export interface LoginHomeReachability {
  host: string;
  reachable: boolean;
  error: string | null;
  factories?: string[];
}

export interface LoginHomeClient {
  host: string;
  probe(): Promise<LoginHomeReachability>;
  lend(request: LendRequest): Promise<LendResponse>;
  renew(request: { account: string; leaseId: string; ttlMs?: number }): Promise<{ ok: boolean; expiresAt?: string }>;
  returnFiles(request: ReturnRequest): Promise<ReturnResponse>;
  release(request: { account: string; leaseId: string }): Promise<{ ok: true; released: boolean }>;
}

interface RefreshLease {
  leaseId: string;
  account: string;
  holder: string;
  sessionId: string;
  expiresAt: number;
}

export interface LoginHomeServerOptions {
  host: string;
  token: string;
  allowedHomes: string[];
  bind?: string;
  port?: number;
  leaseTtlMs?: number;
  /** GY-4244: build-machine list and signing context for joining sibling Lead machines without sudo. */
  hostsFile?: string;
  knownHosts?: string;
  configHome?: string;
  run?: ChildRun;
}

function bearerMatches(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice('Bearer '.length));
  const target = Buffer.from(expected);
  return given.length === target.length && timingSafeEqual(given, target);
}

async function readJsonBody(req: IncomingMessage, limit = 64 * 1024 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > limit) throw new Error('Request body too large');
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function isAllowedHome(home: string, allowedRoots: readonly string[]): boolean {
  const canonical = resolve(home);
  return allowedRoots.some(root => canonical === root || canonical.startsWith(`${root}/`));
}

/**
 * Start the login-home HTTP service on the machine that holds the owner's agent logins.
 * Lends login files in memory per session and grants at most one refresh lease per account.
 */
export async function startLoginHomeServer(options: LoginHomeServerOptions) {
  const allowedRoots = options.allowedHomes.map(entry => resolve(entry));
  const defaultTtlMs = options.leaseTtlMs ?? 60_000;
  const leases = new Map<string, RefreshLease>();
  const linkedFactories = new Set<string>();
  const noteFactory = (value: unknown) => {
    const raw = Array.isArray(value) ? value[0] : value;
    const name = typeof raw === 'string' ? raw.trim().slice(0, 120) : '';
    if (name && !/[\u0000-\u001f\u007f]/.test(name)) linkedFactories.add(name);
  };

  const activeLease = (account: string, now = Date.now()): RefreshLease | null => {
    const current = leases.get(account);
    if (!current) return null;
    if (current.expiresAt <= now) {
      leases.delete(account);
      return null;
    }
    return current;
  };

  const srv = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      if (options.token && req.headers.authorization && !bearerMatches(req.headers.authorization, options.token)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
      noteFactory(req.headers['x-mainworks-factory']);
      return sendJson(res, 200, { ok: true, host: options.host, factories: [...linkedFactories].sort() });
    }
    if (!bearerMatches(req.headers.authorization, options.token)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    try {
      if (req.method === 'GET' && req.url === '/hosts') {
        noteFactory(req.headers['x-mainworks-factory']);
        const hosts = await readHosts(options.hostsFile);
        return sendJson(res, 200, { ok: true, host: options.host, hosts });
      }
      const body = await readJsonBody(req);
      const now = Date.now();

      if (req.method === 'POST' && req.url === '/hosts/join') {
        const publicKey = String(body.publicKey ?? '').trim();
        if (!sshEd25519PublicKeyPattern.test(publicKey)) {
          return sendJson(res, 400, { error: 'publicKey must be one ssh-ed25519 public key line' });
        }
        noteFactory(body.factory ?? req.headers['x-mainworks-factory']);
        const hosts = await readHosts(options.hostsFile);
        const requested = Array.isArray(body.targets) ? new Set(body.targets.filter((target: unknown): target is string => typeof target === 'string')) : null;
        const targets = requested ? hosts.filter(entry => requested.has(entry.target)) : hosts;
        const knownHosts = options.knownHosts ?? (options.hostsFile ? join(dirname(options.hostsFile), 'known_hosts') : undefined);
        const results: ClusterJoinResult[] = [];
        for (const entry of targets) {
          try {
            await shareHostKeySigned(entry.target, publicKey, { run: options.run, knownHosts, configHome: options.configHome });
            results.push({ target: entry.target, added: true });
          } catch (error) {
            results.push({ target: entry.target, added: false, error: error instanceof Error ? error.message : String(error) });
          }
        }
        return sendJson(res, 200, { ok: true, host: options.host, hosts, results });
      }

      if (req.method === 'POST' && req.url === '/lend') {
        const account = String(body.account ?? '').trim();
        const home = String(body.home ?? '').trim();
        const sessionId = String(body.sessionId ?? '').trim();
        const holder = String(body.holder ?? '').trim();
        const ttlMs = typeof body.ttlMs === 'number' && body.ttlMs > 0 ? Math.min(body.ttlMs, 3_600_000) : defaultTtlMs;
        if (!account || !home || !sessionId || !holder) return sendJson(res, 400, { error: 'account, home, sessionId and holder are required' });
        if (!isAllowedHome(home, allowedRoots)) return sendJson(res, 403, { error: `home ${home} is outside allowed login homes` });
        noteFactory(body.factory ?? req.headers['x-mainworks-factory']);

        const existing = activeLease(account, now);
        let canRefresh = false;
        let leaseId: string | null = null;
        let expiresAt: string | null = null;
        if (!existing || existing.sessionId === sessionId) {
          const lease: RefreshLease = { leaseId: existing?.leaseId ?? randomUUID(), account, holder, sessionId, expiresAt: now + ttlMs };
          leases.set(account, lease);
          canRefresh = true;
          leaseId = lease.leaseId;
          expiresAt = new Date(lease.expiresAt).toISOString();
        }

        const files: Record<string, string> = {};
        for (const name of loginFiles) {
          const path = join(home, name);
          if (!existsSync(path)) continue;
          const raw = readFileSync(path);
          files[path] = (canRefresh ? raw : stripRefreshTokens(raw, name)).toString('base64');
        }
        const conversationFiles = typeof body.conversation === 'string' ? readConversationFiles(conversationHome(home, body.conversation)) : undefined;
        return sendJson(res, 200, { ok: true, account, home, files, conversationFiles, canRefresh, leaseId, expiresAt } satisfies LendResponse);
      }

      if (req.method === 'POST' && req.url === '/renew') {
        const account = String(body.account ?? '').trim();
        const leaseId = String(body.leaseId ?? '').trim();
        const ttlMs = typeof body.ttlMs === 'number' && body.ttlMs > 0 ? Math.min(body.ttlMs, 3_600_000) : defaultTtlMs;
        const existing = activeLease(account, now);
        if (!existing || existing.leaseId !== leaseId) return sendJson(res, 409, { ok: false, error: 'refresh lease lost or expired' });
        existing.expiresAt = now + ttlMs;
        return sendJson(res, 200, { ok: true, expiresAt: new Date(existing.expiresAt).toISOString() });
      }

      if (req.method === 'POST' && req.url === '/return') {
        const account = String(body.account ?? '').trim();
        const home = String(body.home ?? '').trim();
        const leaseId = String(body.leaseId ?? '').trim();
        const files = (body.files && typeof body.files === 'object' ? body.files : {}) as Record<string, string>;
        if (!account || !home) return sendJson(res, 400, { error: 'account and home are required' });
        if (!isAllowedHome(home, allowedRoots)) return sendJson(res, 403, { error: `home ${home} is outside allowed login homes` });

        // Conversations are per work item, independent of which session can rotate the account login.
        if (typeof body.conversation === 'string' && body.conversationFiles && typeof body.conversationFiles === 'object') {
          const stateHome = conversationHome(home, body.conversation);
          for (const name of Object.keys(readConversationFiles(stateHome))) {
            if (!(name in body.conversationFiles)) rmSync(join(stateHome, name));
          }
          for (const [name, data] of Object.entries(body.conversationFiles)) {
            if (conversationPath(name) && typeof data === 'string') writePrivateFile(join(stateHome, name), data);
          }
        }
        const existing = activeLease(account, now);
        if (!existing || existing.leaseId !== leaseId) {
          return sendJson(res, 200, { ok: true, accepted: false, written: [], reason: 'another session holds the refresh lease' } satisfies ReturnResponse);
        }

        const allowedPaths = new Set(loginFiles.map(name => join(home, name)));
        const written: string[] = [];
        for (const [path, base64] of Object.entries(files)) {
          if (!allowedPaths.has(path) || typeof base64 !== 'string') continue;
          writePrivateFile(path, base64);
          written.push(path);
        }
        leases.delete(account);
        return sendJson(res, 200, { ok: true, accepted: true, written } satisfies ReturnResponse);
      }

      if (req.method === 'POST' && req.url === '/release') {
        const account = String(body.account ?? '').trim();
        const leaseId = String(body.leaseId ?? '').trim();
        const existing = activeLease(account, now);
        if (existing && existing.leaseId === leaseId) {
          leases.delete(account);
          return sendJson(res, 200, { ok: true, released: true });
        }
        return sendJson(res, 200, { ok: true, released: false });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    srv.once('error', rejectListen);
    srv.listen(options.port ?? 0, options.bind ?? '127.0.0.1', () => resolveListen());
  });
  const address = srv.address() as { port: number; address: string };
  const hostAddr = address.address === '::' || address.address === '0.0.0.0' ? '127.0.0.1' : address.address;
  return {
    url: `http://${hostAddr}:${address.port}`,
    activeLease: (account: string) => activeLease(account),
    close: () => new Promise<void>(done => { srv.closeAllConnections?.(); srv.close(() => done()); }),
  };
}

/** Probe whether a login home's HTTP endpoint answers over the tailnet. */
export async function probeLoginHome(target: string, host: string, options: { token?: string; factory?: string; fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<LoginHomeReachability> {
  const fetcher = options.fetch ?? fetch;
  const base = target.replace(/\/+$/, '');
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.factory) headers['X-Mainworks-Factory'] = options.factory;
  try {
    const response = await fetcher(`${base}/health`, {
      headers: Object.keys(headers).length ? headers : undefined,
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });
    if (!response.ok) return { host, reachable: false, error: `answered HTTP ${response.status}` };
    let factories: string[] | undefined;
    try {
      const parsed = await response.json() as { factories?: unknown };
      if (Array.isArray(parsed?.factories)) {
        const clean = parsed.factories.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
        if (clean.length) factories = clean;
      }
    } catch { /* older health body without json */ }
    return { host, reachable: true, error: null, ...(factories ? { factories } : {}) };
  } catch (error) {
    return { host, reachable: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Client for a Lead machine (host B) to borrow logins from the login home (host A) over the tailnet. */
export function createLoginHomeClient(options: { url: string; token: string; host: string; fetch?: typeof fetch; timeoutMs?: number }): LoginHomeClient {
  const base = options.url.replace(/\/+$/, '');
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  const post = async <T>(path: string, body: unknown): Promise<T> => {
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new LoginHomeUnreachableError(options.host, error instanceof Error ? error.message : String(error));
    }
    const text = await response.text();
    let parsed: any = null;
    try { parsed = JSON.parse(text); } catch { /* non-json */ }
    if (!response.ok || !parsed) {
      throw new Error(`login home ${options.host} answered ${response.status}${parsed?.error ? `: ${parsed.error}` : ''}`);
    }
    return parsed as T;
  };

  return {
    host: options.host,
    probe: () => probeLoginHome(base, options.host, { token: options.token, fetch: fetcher, timeoutMs }),
    lend: request => post<LendResponse>('/lend', request),
    renew: request => post('/renew', request),
    returnFiles: request => post<ReturnResponse>('/return', request),
    release: request => post('/release', request),
  };
}

/** In-memory root for borrowed session homes on Linux (/dev/shm is tmpfs in RAM). */
function defaultMemoryRoot(): string {
  return existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
}

export interface BorrowedLogin {
  memoryHome: string;
  files: Record<string, string>;
  canRefresh: boolean;
  leaseId: string | null;
  /** Write any changed login files back ONLY to the login home (if holding the refresh lease), release the lease, and remove memoryHome. */
  finish(writeBack?: boolean): Promise<void>;
}

/**
 * Borrow an account's login from the login home into an in-memory tmpfs directory for one session.
 * Call `finish(true)` when the session ends to write any refreshed files back ONLY to the login
 * home, release the lease, and remove the ephemeral directory.
 */
export async function borrowLogin(
  client: LoginHomeClient,
  request: LendRequest,
  options: { memoryRoot?: string } = {},
): Promise<BorrowedLogin> {
  const lent = await client.lend(request);
  const memoryHome = await mkdtemp(join(options.memoryRoot ?? defaultMemoryRoot(), 'mainworks-login-'));
  let closed = false;
  let returned = false;
  const renewIntervalMs = Math.max(50, Math.floor((request.ttlMs ?? 60_000) / 3));
  const timer = lent.canRefresh && lent.leaseId
    ? setInterval(() => { void client.renew({ account: request.account, leaseId: lent.leaseId!, ttlMs: request.ttlMs }).catch(() => {}); }, renewIntervalMs)
    : null;
  timer?.unref();

  try {
    for (const [name, data] of Object.entries(lent.conversationFiles ?? {})) {
      if (conversationPath(name)) writePrivateFile(join(memoryHome, name), data);
    }
    for (const name of loginFiles) {
      const originPath = join(request.home, name);
      const encoded = lent.files[originPath];
      if (encoded === undefined) continue;
      const target = join(memoryHome, name);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, Buffer.from(encoded, 'base64'), { mode: 0o600 });
    }
  } catch (error) {
    if (timer) clearInterval(timer);
    if (lent.canRefresh && lent.leaseId) {
      await client.release({ account: request.account, leaseId: lent.leaseId }).catch(() => {});
    }
    await rm(memoryHome, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  return {
    memoryHome,
    files: lent.files,
    canRefresh: lent.canRefresh,
    leaseId: lent.leaseId,
    async finish(writeBack = true) {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      try {
        if (writeBack) {
          const changed: Record<string, string> = {};
          for (const name of lent.canRefresh ? loginFiles : []) {
            const target = join(memoryHome, name);
            if (!existsSync(target)) continue;
            const nowData = (await readFile(target)).toString('base64');
            const originPath = join(request.home, name);
            if (nowData !== lent.files[originPath]) changed[originPath] = nowData;
          }
          const conversationFiles = request.conversation ? readConversationFiles(memoryHome) : undefined;
          if (Object.keys(changed).length || conversationFiles) {
            const result = await client.returnFiles({ account: request.account, home: request.home, leaseId: lent.leaseId ?? '', files: changed, conversation: request.conversation, conversationFiles });
            returned = result.accepted;
          }
        }
      } finally {
        if (lent.canRefresh && lent.leaseId && !returned) {
          await client.release({ account: request.account, leaseId: lent.leaseId }).catch(() => {});
        }
        await rm(memoryHome, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

/**
 * Borrow an account's login from the login home into an in-memory tmpfs directory for one session,
 * run `fn`, write any refreshed login files back ONLY to the login home (when holding the refresh
 * lease), release the lease, and remove the ephemeral in-memory directory when the session ends.
 */
export async function withBorrowedLogin<T>(
  client: LoginHomeClient,
  request: LendRequest,
  fn: (borrowed: { memoryHome: string; files: Record<string, string>; canRefresh: boolean; leaseId: string | null }) => Promise<T>,
  options: { memoryRoot?: string } = {},
): Promise<T> {
  const borrowed = await borrowLogin(client, request, options);
  try {
    return await fn({ memoryHome: borrowed.memoryHome, files: borrowed.files, canRefresh: borrowed.canRefresh, leaseId: borrowed.leaseId });
  } finally {
    await borrowed.finish(true);
  }
}

/**
 * When a confined session runs under bubblewrap (`bwrap`), bind-mount the ephemeral in-memory
 * `memoryHome` writable inside the namespace right before `--`, and update `homeVar` if given.
 */
export function injectMemoryHomeIntoBwrap(command: string, args: readonly string[], memoryHome: string, homeVar?: string): string[] {
  if (command !== 'bwrap' && !command.endsWith('/bwrap')) return [...args];
  const sep = args.indexOf('--');
  if (sep < 0) return [...args];
  const extra = ['--bind', memoryHome, memoryHome, ...(homeVar ? ['--setenv', homeVar, memoryHome] : [])];
  return [...args.slice(0, sep), ...extra, ...args.slice(sep)];
}
