// GY-3405, GY-4004, GY-4343: agent sessions on added compute hosts. Runs the runtime in a container via
// graphyard-host-shim `run-session`, streaming login files in memory only, mirroring checkout state back to
// this worktree, relaying `mainworks` CLI calls here, and delegating SSH spawn/env/cleanup to src/hosts.ts.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { defaultChildRun, type ChildRun } from './child-runner.js';
import { cleanupSshSession, coolSessionHost, hostBench, probeHost, readHosts, sessionCooldown, spawnSshSession, sshSessionEnv, type HostRecord, type SessionCooldown } from './hosts.js';
import { remoteShardSession, shardSshSession } from './merge-writer/remote-shards.js';
import { trialImage } from './merge-writer/trial-container.js';
import { trialHotCelsius } from './merge-writer/trial-load.js';
import { conversationPaths, injectMemoryHomeIntoBwrap, withBorrowedLogin, type LoginHomeClient } from './login-home.js';
import { setting } from './setting.js';

export const remoteRuntimes: readonly string[] = ['claude', 'codex', 'opencode', 'cursor'];
export const loginFiles = ['.credentials.json', '.claude.json', 'settings.json', 'auth.json', 'config.toml', 'opencode/auth.json', 'cursor/auth.json', 'cli-config.json'];
const sessionDirectory = '/tmp/mainworks-session', marker = '\u001emainworks-', syncSeconds = 5;

/** Container boot process: installs handed-over files in tmpfs, relays calls/work frames over stderr, and returns changed login files. */
export const sessionBoot = String.raw`import base64, json, os, shutil, subprocess, sys, threading, time
session = '${sessionDirectory}'
def line():
    data = b''
    while (byte := os.read(0, 1)):
        if byte == b'\n': return data
        data += byte
    return data or None
handover = json.loads(line())
files = {path: base64.b64decode(text) for path, text in handover['files'].items()}
for path, data in files.items():
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'wb') as out_file: out_file.write(data)
os.makedirs(os.environ['HOME'], mode=0o700, exist_ok=True)
os.makedirs(session, mode=0o700, exist_ok=True)
git = lambda *words, env=None: subprocess.run(['git'] + list(words), capture_output=True, env=env)
out = lambda *words, env=None: git(*words, env=env).stdout.decode().strip()
start = out('rev-parse', 'HEAD')
fifo_path = os.path.join(session, 'calls')
if os.path.exists(fifo_path): os.remove(fifo_path)
os.mkfifo(fifo_path, 0o600)
lock, state, pending, sent, unfinished = threading.Lock(), threading.Lock(), set(), {}, False
def write(data):
    while data: data = data[os.write(2, data):]
def say(kind, text):
    global unfinished
    with lock:
        write((b'\n' if unfinished else b'') + ('\x1emainworks-' + kind + ' ' + text + '\n').encode())
        unfinished = False
def unbundle(name, data):
    path = os.path.join(session, name)
    open(path, 'wb').write(base64.b64decode(data))
    return out('bundle', 'unbundle', path).split()
prior = handover.get('priorAttempts')
if prior:
    if prior.get('bundle'): unbundle('prior.bundle', prior['bundle'])
    for ref, oid in prior.get('refs', {}).items(): git('update-ref', ref, oid)
def sync():
    try: send()
    except Exception: pass
def send():
    with state:
        head = out('rev-parse', 'HEAD')
        if not head: return
        merge_head = out('rev-parse', '-q', '--verify', 'MERGE_HEAD') or None
        unmerged = [entry for entry in out('diff', '--name-only', '--diff-filter=U').splitlines() if entry] if merge_head else []
        msg_path = merge_head and out('rev-parse', '--path-format=absolute', '--git-path', 'MERGE_MSG')
        merge_msg = open(msg_path, 'r', encoding='utf-8', errors='replace').read() if msg_path and os.path.exists(msg_path) else None
        index = os.path.join(session, 'index')
        shutil.copyfile(out('rev-parse', '--path-format=absolute', '--git-path', 'index'), index)
        env = dict(os.environ, GIT_INDEX_FILE=index, GIT_AUTHOR_NAME='Mainworks', GIT_AUTHOR_EMAIL='mainworks@localhost', GIT_COMMITTER_NAME='Mainworks', GIT_COMMITTER_EMAIL='mainworks@localhost')
        git('add', '-A', '--', '.', ':(exclude)node_modules', env=env)
        tree = out('write-tree', env=env)
        if sent.get('state') == (head, tree, merge_head, tuple(unmerged)): return
        work = head if tree == out('rev-parse', 'HEAD^{tree}') else out('commit-tree', tree, '-p', head, '-m', 'uncommitted work', env=env)
        if not work: return
        bundle = None
        if work != start:
            git('update-ref', 'refs/graphyard/work', work)
            path = os.path.join(session, 'work.bundle')
            if git('bundle', 'create', path, 'refs/graphyard/work', '^' + start, *(['^' + sent['head']] if sent.get('head') else [])).returncode == 0:
                bundle = base64.b64encode(open(path, 'rb').read()).decode()
        payload = {'head': head, 'work': work, 'bundle': bundle, **({'mergeHead': merge_head, 'unmerged': unmerged, 'mergeMsg': merge_msg} if merge_head else {})}
        say('work', json.dumps(payload))
        sent.update(head=head, state=(head, tree, merge_head, tuple(unmerged)))
def said():
    global unfinished
    while (data := os.read(runtime.stderr.fileno(), 65536)):
        with lock:
            write(data.replace(b'\x1e', b'^'))
            unfinished = not data.endswith(b'\n')
def calls():
    while True:
        with open(fifo_path) as fifo:
            for request in fifo:
                pending.add(json.loads(request)['id'])
                sync()
                say('call', request.strip())
def answers():
    while (text := line()) is not None:
        reply = json.loads(text)
        if reply.get('commits'):
            with state:
                tips = unbundle('answer.bundle', reply['commits'])
                if tips: git('reset', '-q', '--hard', tips[0]) if out('rev-parse', '-q', '--verify', 'MERGE_HEAD') else git('merge', '-q', '--ff-only', tips[0])
                if reply.get('originRef') and reply.get('originSha'): git('update-ref', reply['originRef'], reply['originSha'])
        elif reply.get('merge'):
            merge = reply['merge']
            with state:
                if merge.get('bundle'): unbundle('merge.bundle', merge['bundle'])
                if merge.get('ref'): git('update-ref', merge['ref'], merge['head'])
                if out('rev-parse', '-q', '--verify', 'MERGE_HEAD') != merge['head']: git('merge', '--no-commit', '--no-edit', merge.get('ref') or merge['head'])
        target = os.path.join(session, 'answer-' + reply['id'] + '.json')
        open(target + '.part', 'wb').write(text)
        os.rename(target + '.part', target)
        pending.discard(reply['id'])
    runtime.terminate()
def watch():
    while True:
        time.sleep(handover.get('syncSeconds', ${syncSeconds}))
        if not pending: sync()
runtime = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, stderr=subprocess.PIPE)
say('started', '{}')
errors = threading.Thread(target=said, daemon=True)
errors.start()
for task in (calls, answers, watch): threading.Thread(target=task, daemon=True).start()
code = runtime.wait()
errors.join(5)
sync()
paths = list(handover['back'])
for root in handover.get('conversation', []):
    if os.path.isfile(root) and not os.path.islink(root): paths.append(root)
    elif os.path.isdir(root) and not os.path.islink(root):
        for directory, dirs, names in os.walk(root):
            dirs[:] = [name for name in dirs if not os.path.islink(os.path.join(directory, name))]
            paths.extend(os.path.join(directory, name) for name in names if not os.path.islink(os.path.join(directory, name)))
back = {}
for path in paths:
    try: now = open(path, 'rb').read()
    except OSError: continue
    if path not in handover['back'] or now != files.get(path): back[path] = base64.b64encode(now).decode()
say('login', json.dumps(back))
sys.exit(code)
`;

const sessionRelay = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const session = ${JSON.stringify(sessionDirectory)}, id = randomUUID();
writeFileSync(session + '/calls', JSON.stringify({ id, argv: process.argv.slice(2) }) + '\\n', { flag: 'a' });
const answer = session + '/answer-' + id + '.json';
while (!existsSync(answer)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
const reply = JSON.parse(readFileSync(answer, 'utf8'));
process.stdout.write(reply.stdout); process.stderr.write(reply.stderr); process.exitCode = reply.status;
`;

export interface RemoteSession {
  target: string; worktree: string; hostsFile?: string;
  localArgv?: string[]; noLocal?: boolean; onLocal?: () => void;
  homes: string[];
  loginHome?: { client: LoginHomeClient; account: string; home: string; sessionId: string; holder: string; factory?: string; homeVariable?: string | null; conversation?: string };
  cli: string; argv: string[]; env: Record<string, string>; confine?: string[];
  run?: ChildRun; image?: string; syncSeconds?: number; output?: NodeJS.WritableStream; errors?: NodeJS.WritableStream;
}

const droppedExit = 255;
/** GY-4131: exit code when `noLocal` is set and host preparation failed (distinct from 75 release handover). */
export const remoteFallbackExit = 76;

function remoteSettingsFiles(argv: readonly string[], worktree: string): string[] {
  const root = resolve(worktree), paths: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i]!, value = word === '--settings' ? argv[++i] : word.startsWith('--settings=') ? word.slice(11) : undefined;
    if (!value || !isAbsolute(value)) continue;
    const target = resolve(value);
    if (target === root || target.startsWith(`${root}/`)) continue;
    try { if (statSync(target).isFile()) paths.push(value); } catch {}
  }
  return [...new Set(paths)];
}

class SessionPreparationError extends Error {}

/** Preparation never ends the attempt: the same supervisor starts its local command instead. */
export async function runRemoteSession(input: RemoteSession): Promise<number> {
  const paused = await sessionCooldown(input.target, input.hostsFile);
  try {
    if (paused) throw new SessionPreparationError(paused.reason);
    return await runOnHost(input);
  } catch (error) {
    if (!(error instanceof SessionPreparationError)) throw error;
    if (!paused) await coolSessionHost(input.target, error.message, input.hostsFile);
    (input.errors ?? process.stderr).write(`Sessions paused on ${input.target}: ${error.message}. Starting this attempt on this machine.\n`);
    input.onLocal?.();
    if (input.noLocal) return remoteFallbackExit;
    const [command, ...args] = input.localArgv ?? [...input.confine ?? [], ...input.argv];
    const spawnLocal = (cmd: string, cmdArgs: string[], env: Record<string, string>) => new Promise<number>((done, fail) => {
      const child = spawn(cmd, cmdArgs, { cwd: input.worktree, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', chunk => (input.output ?? process.stdout).write(chunk));
      child.stderr.on('data', chunk => (input.errors ?? process.stderr).write(chunk));
      child.on('error', fail);
      child.on('close', code => done(code ?? droppedExit));
    });
    if (!input.loginHome) return spawnLocal(command!, args, input.env);
    const lh = input.loginHome;
    return withBorrowedLogin(lh.client, { account: lh.account, home: lh.home, sessionId: lh.sessionId, holder: lh.holder, conversation: lh.conversation, ...(lh.factory ? { factory: lh.factory } : {}) }, ({ memoryHome }) => {
      const localEnv = Object.fromEntries(Object.entries(input.env).map(([k, v]) => [k, v === lh.home ? memoryHome : v]));
      if (lh.homeVariable) localEnv[lh.homeVariable] = memoryHome;
      return spawnLocal(command!, injectMemoryHomeIntoBwrap(command!, args, memoryHome, lh.homeVariable ?? undefined), localEnv);
    });
  }
}

/** Run one agent session on `target` and return its exit code; the commits it made are in the worktree after. */
async function runOnHost(input: RemoteSession): Promise<number> {
  const run = input.run ?? defaultChildRun, output = input.output ?? process.stdout, errors = input.errors ?? process.stderr;
  const git = async (...args: string[]) => String(await run('git', ['-C', input.worktree, ...args])).trim();
  const gitPath = (name: string) => git('rev-parse', '--path-format=absolute', '--git-path', name);
  const sha = await git('rev-parse', 'HEAD'), root = dirname(await git('rev-parse', '--path-format=absolute', '--git-common-dir'));
  const transport = shardSshSession(run);
  const shards = remoteShardSession({ root, sha, image: input.image ?? trialImage(), run, deadline: Date.now() + 24 * 3600_000, transport });
  const scratch = await mkdtemp(join(tmpdir(), 'mainworks-session-'));
  let borrowed: Awaited<ReturnType<LoginHomeClient['lend']>> | null = null, borrowedReturned = false;
  let leaseRenewTimer: ReturnType<typeof setInterval> | null = null;
  try {
    let runName: string;
    try { runName = await shards.ready(input.target); }
    catch (error) { throw new SessionPreparationError(error instanceof Error ? error.message : String(error)); }
    let login: string[], loginEntries: [string, string][], containerHomes: string[];
    if (input.loginHome) {
      const lh = input.loginHome;
      borrowed = await lh.client.lend({ account: lh.account, home: lh.home, sessionId: lh.sessionId, holder: lh.holder, conversation: lh.conversation, ...(lh.factory ? { factory: lh.factory } : {}) });
      if (borrowed.canRefresh && borrowed.leaseId) {
        const leaseId = borrowed.leaseId;
        leaseRenewTimer = setInterval(() => { void lh.client.renew({ account: lh.account, leaseId }).catch(() => {}); }, 20_000);
        leaseRenewTimer.unref();
      }
      loginEntries = Object.entries(borrowed.files);
      login = loginEntries.map(([path]) => path);
      loginEntries.push(...Object.entries(borrowed.conversationFiles ?? {}).map(([name, data]): [string, string] => [join(lh.home, name), data]));
      containerHomes = [lh.home];
    } else {
      login = input.homes.flatMap(home => loginFiles.map(name => join(home, name)).filter(existsSync));
      loginEntries = login.map(path => [path, readFileSync(path).toString('base64')]);
      containerHomes = input.homes;
    }
    const harness = remoteSettingsFiles(input.argv, input.worktree);
    const files = Object.fromEntries([...loginEntries, ...harness.map(path => [path, readFileSync(path).toString('base64')]), [input.cli, Buffer.from(sessionRelay).toString('base64')]]);
    const [gitName, gitEmail] = [await git('config', 'user.name').catch(() => ''), await git('config', 'user.email').catch(() => '')];
    const request = {
      argv: ['python3', '-I', '-c', sessionBoot, basename(input.argv[0]!), ...input.argv.slice(1)],
      env: sshSessionEnv(input.env, { cli: input.cli, gitName, gitEmail }),
      cwd: input.worktree, homes: [...new Set([...containerHomes, ...harness.map(dirname), dirname(input.cli)])],
    };
    const bundleToBase64 = async (name: string, refs: string | string[], before: string) => {
      const path = join(scratch, `${name}.bundle`);
      try { await git('bundle', 'create', path, ...(Array.isArray(refs) ? refs : [refs]), `^${before}`); return readFileSync(path).toString('base64'); }
      finally { await rm(path, { force: true }); }
    };
    const priorAttempts = async () => {
      const match = /^graphyard\/(.+)-(\d+)$/.exec(await git('rev-parse', '--abbrev-ref', 'HEAD').catch(() => ''));
      const epoch = match ? Number(match[2]) : 0;
      if (!match || epoch <= 1) return undefined;
      const refs: Record<string, string> = {};
      for (const line of (await git('for-each-ref', '--format=%(refname) %(objectname)', `refs/heads/graphyard/${match[1]}-*`).catch(() => '')).split('\n')) {
        const [ref, oid] = line.split(' '), prior = ref && /^refs\/heads\/graphyard\/(.+)-(\d+)$/.exec(ref);
        if (prior && prior[1] === match[1] && oid && Number(prior[2]) >= 1 && Number(prior[2]) < epoch) refs[ref] = oid;
      }
      const names = Object.keys(refs);
      if (!names.length) return undefined;
      const bundle = await git('rev-list', '-n', '1', ...names, '--not', sha).catch(() => '') ? await bundleToBase64('prior', names, sha) : null;
      return { refs, bundle };
    };
    const mirror = async (body: string) => {
      const { head, work, bundle, mergeHead, unmerged, mergeMsg } = JSON.parse(body) as {
        head: string; work: string; bundle: string | null; mergeHead?: string | null; unmerged?: string[]; mergeMsg?: string | null;
      };
      if (bundle) {
        const path = join(scratch, `${randomUUID()}.bundle`);
        await writeFile(path, Buffer.from(bundle, 'base64'));
        await git('bundle', 'unbundle', path);
        await rm(path, { force: true });
      }
      await git('reset', '-q', '--hard', head);
      await git('clean', '-fdq', '-e', 'node_modules');
      if (mergeHead) {
        if (!unmerged?.length) {
          await git('read-tree', '-u', '--reset', work);
          await writeFile(await gitPath('MERGE_HEAD'), `${mergeHead}\n`);
          await writeFile(await gitPath('MERGE_MSG'), mergeMsg ?? `Merge commit '${mergeHead}'\n`);
          return;
        }
        await git('merge', '--no-commit', '--no-edit', mergeHead).catch(() => '');
      }
      if (work !== head) {
        const index = join(scratch, `${randomUUID()}.index`), current = await gitPath('index');
        try {
          if (existsSync(current)) await copyFile(current, index);
          await run('git', ['-C', input.worktree, 'read-tree', '-u', '--reset', work], { env: { ...process.env, GIT_INDEX_FILE: index } });
        } finally { await rm(index, { force: true }); }
        if (mergeHead && unmerged?.length) {
          const still = new Set(unmerged);
          const resolved = (await git('diff', '--name-only', '--diff-filter=U').catch(() => '')).split('\n').filter(p => p && !still.has(p));
          if (resolved.length) await git('add', '--', ...resolved);
        }
      }
    };
    const originRefFor = async (oid: string) => (await git('for-each-ref', '--format=%(objectname) %(refname)', 'refs/remotes/origin/').catch(() => ''))
      .split('\n').map(line => line.split(' ')).find(([id, ref]) => id === oid && ref && ref !== 'refs/remotes/origin/HEAD')?.[1] ?? 'refs/remotes/origin/main';
    const relayCall = async (text: string, write: (data: string) => void) => {
      const { id, argv } = JSON.parse(text) as { id: string; argv: string[] };
      let reply: Record<string, unknown> = { status: 1, stdout: '', stderr: '', commits: null };
      try {
        const before = await git('rev-parse', 'HEAD');
        const [program, ...words] = [...input.confine ?? [], process.execPath, input.cli, ...argv];
        const ran = await new Promise<{ status: number; stdout: string; stderr: string }>(done => execFile(program!, words, { cwd: input.worktree, maxBuffer: 64 * 1024 * 1024 },
          (error, stdout, stderr) => done({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) })));
        const after = await git('rev-parse', 'HEAD'), mergeHead = await git('rev-parse', '-q', '--verify', 'MERGE_HEAD').catch(() => '');
        if (after !== before) {
          const secondParent = await git('rev-parse', '-q', '--verify', 'HEAD^2').catch(() => '');
          reply = { ...ran, commits: await bundleToBase64(id, 'HEAD', before), ...(secondParent ? { originRef: await originRefFor(secondParent), originSha: secondParent } : {}) };
        } else if (mergeHead) {
          const ref = await originRefFor(mergeHead);
          const bundleRef = (await git('rev-parse', '-q', '--verify', ref).catch(() => '')) === mergeHead ? ref : 'MERGE_HEAD';
          reply = { ...ran, commits: null, merge: { head: mergeHead, ref, bundle: await bundleToBase64(`${id}-merge`, bundleRef, before) } };
        } else reply = { ...ran, commits: null };
      } catch (error) { reply.stderr = `mainworks relay: ${error instanceof Error ? error.message : String(error)}\n`; }
      write(`${JSON.stringify({ id, ...reply })}\n`);
    };
    const envSync = Number(setting('SESSION_SYNC_SECONDS'));
    const syncInterval = input.syncSeconds ?? (Number.isFinite(envSync) && envSync > 0 ? envSync : syncSeconds);
    const prior = await priorAttempts();
    const handover = { files, back: login, conversation: input.loginHome?.conversation ? conversationPaths.map(name => join(input.loginHome!.home, name)) : [], ...(syncInterval !== syncSeconds ? { syncSeconds: syncInterval } : {}), ...(prior ? { priorAttempts: prior } : {}) };
    let agentStarted = false, preparationError = '', printed = false, queue = Promise.resolve();
    const code = await transport.session(input.target, words => spawnSshSession(words, `run-session ${runName}`, {
      stdin: `${JSON.stringify(request)}\n${JSON.stringify(handover)}\n`,
      onStdout: chunk => { printed = true; output.write(chunk); },
      onStderrLine: (line, write) => {
        if (!line.startsWith(marker)) { printed = true; preparationError = (preparationError + line + '\n').slice(-500); errors.write(`${line}\n`); return; }
        const space = line.indexOf(' '), kind = line.slice(marker.length, space), body = line.slice(space + 1);
        queue = queue.then(async () => {
          if (kind === 'started') agentStarted = true;
          else if (kind === 'call') await relayCall(body, write);
          else if (kind === 'work') await mirror(body);
          else if (kind === 'login') {
            const back = JSON.parse(body) as Record<string, string>;
            if (input.loginHome && borrowed) {
              const lh = input.loginHome;
              if (Object.keys(back).length || lh.conversation) {
                const conversationFiles = lh.conversation ? Object.fromEntries(Object.entries(back).filter(([p]) => !login.includes(p) && p.startsWith(`${lh.home}/`)).map(([p, d]) => [p.slice(lh.home.length + 1), d])) : undefined;
                borrowedReturned = (await lh.client.returnFiles({ account: lh.account, home: lh.home, leaseId: borrowed.leaseId ?? '', files: borrowed.canRefresh ? Object.fromEntries(Object.entries(back).filter(([p]) => login.includes(p))) : {}, conversation: lh.conversation, conversationFiles })).accepted;
              }
            } else for (const [path, text] of Object.entries(back)) if (login.includes(path)) writeFileSync(path, Buffer.from(text, 'base64'), { mode: 0o600 });
          }
        }).catch(error => { errors.write(`mainworks relay: ${error instanceof Error ? error.message : String(error)}\n`); });
      },
      onError: error => { preparationError = error.message; },
      beforeClose: () => queue,
    }));
    if (code !== 0 && (!agentStarted || (!printed && code !== droppedExit))) throw new SessionPreparationError(preparationError.trim() || (agentStarted ? `the agent exited ${code} before writing any output` : `helper exited ${code} before the agent started`));
    if (code === droppedExit) errors.write(`The session on ${input.target} ended: the host dropped, so the attempt ends and the item returns to the queue\n`);
    return code;
  } finally {
    await cleanupSshSession({
      timer: leaseRenewTimer,
      tasks: [
        ...(input.loginHome && borrowed?.canRefresh && borrowed.leaseId && !borrowedReturned
          ? [() => input.loginHome!.client.release({ account: input.loginHome!.account, leaseId: borrowed!.leaseId! })] : []),
        () => shards.close(),
      ],
      scratch,
    });
  }
}

/** A ready, cool added host open to sessions with room for one more of `kind` and shard room left; null keeps the session on this machine. */
export async function remoteSessionHost(kind: string, live: () => readonly string[], run: ChildRun = defaultChildRun, file?: string): Promise<string | null> {
  if (!remoteRuntimes.includes(kind)) return null;
  for (const host of await readHosts(file).catch(() => [])) {
    if (await sessionCooldown(host.target, file) || await hostBench(host.target, file)) continue;
    const mine = live().filter(target => target === host.target).length;
    if (!host.sessions || mine >= host.sessions) continue;
    const probe = await probeHost(host.target, run);
    const shardRoom = probe.ok && probe.cores ? probe.cores - 2 - (probe.load ?? 0) : 0;
    const limit = typeof host.hotCelsius === 'number' && Number.isFinite(host.hotCelsius) ? host.hotCelsius : (probe.ok ? probe.limit : trialHotCelsius);
    if (!probe.ok || !probe.verbs?.includes('run-session:1') || (probe.celsius !== null && probe.celsius >= limit) || shardRoom <= 0) continue;
    if (probe.share) {
      const room = Math.min(probe.share.sessionsTotal, Math.max(probe.share.sessions, Math.max(0, probe.share.sessionsTotal - probe.share.sessionsOthers)));
      if (probe.share.sessionsTotal <= 0 || mine >= Math.min(host.sessions, room)) continue;
    }
    return host.target;
  }
  return null;
}

export function builderSessionCounts(running: readonly (string | null)[], hosts: readonly (Pick<HostRecord, 'target' | 'sessions'> & { sessionCooldown?: SessionCooldown | null; takesNone?: string })[]) {
  return {
    coordinator: running.filter(host => !host).length,
    hosts: hosts.filter(host => host.sessions).map(host => ({ host: host.target, running: running.filter(entry => entry === host.target).length, room: host.sessions!, ...(host.takesNone ? { takesNone: host.takesNone } : {}), ...(host.sessionCooldown ? { sessionCooldown: host.sessionCooldown } : {}) })),
  };
}
