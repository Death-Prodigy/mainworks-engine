import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { attachContainedStep, type ContainedStepKind } from './model/contained-step.js';

/**
 * What a worker session must be able to write, and how each runtime's sandbox is made to allow it.
 *
 * A worker edits its worktree, commits, runs `mainworks sync` (a `git fetch` writes FETCH_HEAD, a
 * merge writes the index and MERGE_HEAD) and pushes. A linked worktree keeps that state outside
 * itself: its own administrative directory is `<common>/.git/worktrees/<name>`, and objects and
 * refs live in the common Git directory. Codex's workspace-write sandbox protects every `.git` it
 * finds under a writable root, following a worktree's `gitdir:` pointer too, so granting the
 * common directory alone leaves the worktree's own admin directory read-only; only an explicit
 * grant of that exact path lifts it (GY-134).
 *
 * The common Git directory is itself a granted root (GY-2977): every ref transaction takes its
 * `packed-refs` lock and rewrites that file under it, so the runtime sandbox must allow creating
 * `<common>/packed-refs.lock` and renaming it to `<common>/packed-refs`. GY-1321 kept it off the
 * grant list because Codex's bwrap creates mount points under each granted root (`<root>/.git`) and
 * the coordinator confinement then bound `.git` read-only, which refused those mount points before
 * any command ran; GY-2967 re-exposes the common directory writable (with the coordinator's own
 * index, HEAD, config, hooks and non-`graphyard/` refs re-bound read-only inside it), so the grant
 * is safe. The shared paths the confinement also re-exposes — objects, remote-tracking and
 * `graphyard/` branch refs and their reflogs — stay on the list beside it. A linked worktree's
 * FETCH_HEAD, index and HEAD live in its own admin directory.
 */
export interface WorkerPaths { worktree: string; gitDir: string | null; commonDir: string | null }

type Git = (cwd: string, args: string[]) => string;
const git: Git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

export function workerPaths(worktree: string, run: Git = git): WorkerPaths {
  if (run === git && !process.env.GIT_DIR && !process.env.GIT_COMMON_DIR) {
    const dotGit = resolve(worktree, '.git');
    try {
      const info = lstatSync(dotGit);
      if (info.isDirectory() && existsSync(join(dotGit, 'HEAD'))) return { worktree, gitDir: dotGit, commonDir: dotGit };
      if (info.isFile()) {
        const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
        if (match) {
          const target = resolve(worktree, match[1]);
          if (isDirectory(target) && existsSync(join(target, 'HEAD'))) {
            // A linked worktree's admin directory names its common directory, as git itself reads it.
            const common = existsSync(join(target, 'commondir')) ? resolve(target, readFileSync(join(target, 'commondir'), 'utf8').trim()) : target;
            if (isDirectory(common)) return { worktree, gitDir: target, commonDir: common };
          }
        }
      }
    } catch { /* fall through to git rev-parse */ }
  }
  const ask = (...args: string[]) => { try { return run(worktree, args) || null; } catch { return null; } };
  return { worktree, gitDir: ask('rev-parse', '--absolute-git-dir'), commonDir: ask('rev-parse', '--path-format=absolute', '--git-common-dir') };
}
/** The shared Git paths under `commonDir` a worker writes, as the coordinator confinement re-exposes them — the common directory itself first (GY-2977: packed-refs lock), then the narrower paths beside it. */
export const sharedGitPaths = (commonDir: string) => [commonDir, ...[['objects'], ['refs', 'remotes'], ['logs', 'refs', 'remotes'], ['refs', 'heads', 'graphyard'], ['logs', 'refs', 'heads', 'graphyard']].map(parts => join(commonDir, ...parts))];
const isDirectory = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };
export const writablePaths = (paths: WorkerPaths) => {
  // A checkout that is not a linked worktree writes through the common directory as its own.
  const shared = paths.commonDir && paths.commonDir !== paths.gitDir ? sharedGitPaths(paths.commonDir).filter(isDirectory) : [];
  return [...new Set([paths.worktree, paths.gitDir, ...shared].filter((path): path is string => !!path))];
};

/**
 * What a reviewer or producer session writes (GY-1507, GY-2977): the same Git paths as a worker
 * (`writablePaths`), including the common Git directory so the runtime sandbox can take the
 * packed-refs lock. The outer coordinator confinement still re-binds the coordinator's own index,
 * HEAD, config, hooks and non-`graphyard/` refs read-only. Its directory is anchored at the common
 * directory (reviewer.ts anchorSessionCheckout), so Git reports that as its own Git directory; only a
 * linked worktree's own admin directory is granted as such. It also adds its detached worktree with
 * `git worktree add`, which registers under `<common>/worktrees`, the area the coordinator
 * confinement re-exposes to a session that has no admin directory yet.
 */
export function sessionWritablePaths(directory: string, commonDir: string | null, run: Git = git) {
  const own = workerPaths(directory, run), common = commonDir ?? own.commonDir;
  const gitDir = own.gitDir && own.gitDir !== common ? own.gitDir : null;
  const worktrees = common ? [join(common, 'worktrees')].filter(isDirectory) : [];
  return [...new Set([...writablePaths({ worktree: directory, gitDir, commonDir: common }), ...worktrees])];
}

/** A runtime whose launch arguments carry a filesystem sandbox, and how that sandbox is granted and probed. */
export interface RuntimeSandbox {
  /** The write-restricting mode the arguments select, or null when they leave writes unrestricted. */
  mode: (args: string[]) => string | null;
  grant: (paths: string[]) => string[];
  /** The command that runs `script` inside the same sandbox the arguments describe. */
  probe: (args: string[], cwd: string, script: string[], externallyConfined?: boolean) => { command: string; args: string[] };
}

/** Only after the outer OS boundary is installed: Landlock forbids subsequent mounts, so
 * Codex must not try to construct a second bubblewrap sandbox inside that boundary. */
export function confinedRuntimeArgs(command: string, args: readonly string[]): string[] {
  if (basename(command) !== 'codex') return [...args];
  const kept = args.flatMap((arg, index) => {
    if (arg === '--sandbox' || arg === '-s' || args[index - 1] === '--sandbox' || args[index - 1] === '-s' || arg.startsWith('--sandbox=')) return [];
    return [arg];
  });
  return [...kept, '--sandbox', 'danger-full-access'];
}

const flagValue = (args: string[], ...flags: string[]) => {
  let value: string | null = null;
  args.forEach((arg, index) => {
    if (flags.includes(arg) && index + 1 < args.length) value = args[index + 1];
    for (const flag of flags) if (arg.startsWith(`${flag}=`)) value = arg.slice(flag.length + 1);
  });
  return value as string | null;
};
const flagValues = (args: string[], ...flags: string[]) => args.flatMap((arg, index) => flags.includes(arg) && index + 1 < args.length ? [args[index + 1]] : flags.flatMap(flag => arg.startsWith(`${flag}=`) ? [arg.slice(flag.length + 1)] : []));
const probeProfile = 'mainworks-launch-probe';

export const runtimeSandboxes: Record<string, RuntimeSandbox> = {
  // Pi has no filesystem sandbox of its own (GY-1746): it runs under the coordinator's read-only-mount
  // confinement with its worktree writable, so it restricts nothing itself, is granted nothing, and
  // is probed as itself behind that confinement. A host that cannot apply the confinement refuses
  // the launch, as for any runtime without a sandbox.
  pi: {
    mode: () => null,
    grant: () => [],
    probe: (_args, _cwd, script) => ({ command: script[0], args: script.slice(1) }),
  },
  codex: {
    mode: args => {
      const mode = flagValue(args, '--sandbox', '-s');
      return mode === 'danger-full-access' ? null : mode;
    },
    grant: paths => paths.flatMap(path => ['--add-dir', path]),
    // `codex sandbox` takes a permissions profile rather than the legacy mode flag, so the probe
    // states the same policy as one: the session's own root and every `--add-dir` writable under
    // workspace-write, nothing writable under read-only. Codex applies its `.git` protection to
    // the profile exactly as it does to the mode, which is what makes the probe meaningful.
    probe: (args, cwd, script, externallyConfined = false) => {
      if (externallyConfined) return { command: 'codex', args: ['sandbox', '-P', ':danger-full-access', '--', ...script] };
      const writable = runtimeSandboxes.codex.mode(args) === 'workspace-write' ? [':workspace_roots', ...addedDirectories(args, cwd)] : [];
      const filesystem = [['/', 'read'], ...writable.map(path => [path, 'write'])].map(([path, access]) => `${JSON.stringify(path)}=${JSON.stringify(access)}`).join(', ');
      // The launch's network grant is the profile's too: a probe that reaches GitHub (GY-1008's
      // credential probe) would otherwise fail on name resolution while the worker's own push works.
      const network = flagValues(args, '-c', '--config').includes('sandbox_workspace_write.network_access=true') ? ['-c', `permissions.${probeProfile}.network.enabled=true`] : [];
      return { command: 'codex', args: ['sandbox', '-P', probeProfile, '-C', cwd, '-c', `permissions.${probeProfile}.filesystem={${filesystem}}`, ...network, '--', ...script] };
    },
  },
};
const addedDirectories = (args: string[], cwd?: string) => args.flatMap((arg, index) => arg === '--add-dir' && index + 1 < args.length ? [args[index + 1]] : arg.startsWith('--add-dir=') ? [arg.slice(10)] : []).map(path => cwd ? resolve(cwd, path) : path);

/**
 * The launch arguments with every path a worker writes granted to the runtime's sandbox, once each.
 * The session starts in `cwd`, which the sandbox already treats as its workspace root; every other
 * path is written relative to it when that is shorter, because the typed launch line is bounded
 * (`launchCommandLimit`) and a managed worktree sits three levels below the shared Git directory.
 */
export function grantWorkerPaths(kind: string | undefined, args: string[], paths: string[], cwd: string) {
  const sandbox = kind ? runtimeSandboxes[kind] : undefined;
  if (!sandbox || sandbox.mode(args) !== 'workspace-write') return args;
  const granted = new Set([cwd, ...addedDirectories(args)].map(path => resolve(cwd, path)));
  const missing = [...new Set(paths.map(path => resolve(cwd, path)))].filter(path => !granted.has(path));
  return [...args, ...sandbox.grant(missing.map(path => { const near = relative(cwd, path); return near.length < path.length ? near : path; }))];
}

export class WorkerSandboxError extends Error {
  constructor(readonly runtime: string, readonly path: string, readonly detail: string, readonly role = 'worker') {
    super(`${role[0].toUpperCase()}${role.slice(1)} launch failed: the ${runtime} sandbox cannot write ${path} (${detail}), so the ${role} would fail at its first ${role === 'worker' ? 'commit or sync' : 'command'}. Grant ${path} in the launch's sandbox arguments`);
    this.name = 'WorkerSandboxError';
  }
}

export type SandboxExec = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => string;
const exec: SandboxExec = (command, args, options) => execFileSync(command, args, { ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000, killSignal: 'SIGKILL' });

// Creates and removes one file in each path, stopping at the first it cannot write.
const probeScript = 'for p do f="$p/.graphyard-sandbox-probe-$$"; if err=$( { : > "$f"; } 2>&1 ); then rm -f "$f"; else printf "unwritable\\t%s\\t%s\\n" "$p" "$err"; exit 3; fi; done; echo writable';

/**
 * Proves, before the worker is reported started, that the sandbox its launch arguments describe
 * lets it write every path it needs, in the environment the session runs in: behind the
 * coordinator confinement words the launch carries (`confinement`, GY-1321), so a runtime sandbox
 * that cannot even start inside that read-only mount fails here, not at the worker's first command.
 * A runtime without a write-restricting sandbox and without confinement words is probed from the
 * launcher itself. Throws WorkerSandboxError naming the first path it cannot write, or the path
 * the sandbox could not start on.
 */
export function verifyWorkerSandbox(launch: { kind?: string; args: string[]; environment?: Record<string, string>; confinement?: readonly string[]; role?: string }, cwd: string, paths: string[], run: SandboxExec = exec) {
  const kind = launch.kind ?? 'unknown', role = launch.role;
  const sandbox = runtimeSandboxes[kind];
  const wrapper = launch.confinement ?? [];
  if ((!sandbox || sandbox.mode(launch.args) === null) && !wrapper.length) {
    for (const path of paths) {
      const file = resolve(path, `.graphyard-sandbox-probe-${process.pid}`);
      try { writeFileSync(file, ''); rmSync(file, { force: true }); }
      catch (error) { throw new WorkerSandboxError(kind, path, error instanceof Error ? error.message : String(error), role); }
    }
    return { runtime: kind, sandbox: null, verified: paths };
  }
  const script = ['/bin/sh', '-c', probeScript, 'sh', ...paths];
  const inner = sandbox && sandbox.mode(launch.args) !== null ? sandbox.probe(launch.args, cwd, script, wrapper.length > 0) : { command: script[0], args: script.slice(1) };
  const probe = wrapper.length ? { command: wrapper[0], args: [...wrapper.slice(1), inner.command, ...inner.args] } : inner;
  const where = wrapper.length ? ` inside the coordinator confinement (${wrapper[0]})` : '';
  const probeEnv = { ...process.env, ...launch.environment };
  const stepKind: ContainedStepKind | null = role === 'reviewer' ? 'review' : role === 'producer' ? 'proof' : (!role || role === 'worker') ? 'worker' : null;
  const withProbe = (error: WorkerSandboxError, errorText: string) => stepKind
    ? attachContainedStep(error, { step: stepKind, label: `${kind}-sandbox-probe`, argv: [probe.command, ...probe.args], cwd, env: probeEnv, error: errorText })
    : error;
  let output: string;
  try { output = run(probe.command, probe.args, { cwd, env: probeEnv }); }
  catch (error: any) {
    output = `${error?.stdout ?? ''}`;
    if (!/unwritable\t/.test(output)) {
      // A sandbox that could not start names the path it refused on (`bwrap: Can't create file
      // <path>: Read-only file system`): that path, not the list, is what the launch failed on.
      const stderr = `${error?.stderr ?? ''}`.trim(), refused = environmentFailure({ message: stderr }, cwd);
      const detail = `the sandbox probe \`${inner.command} ${inner.args.slice(0, 1).join(' ')}\`${where} did not run: ${stderr || (error instanceof Error ? error.message : String(error))}`.slice(0, 400);
      throw withProbe(new WorkerSandboxError(kind, refused && stderr ? refused.path : paths.join(', '), detail, role), detail);
    }
  }
  const denied = /^unwritable\t([^\t]*)\t(.*)$/m.exec(output);
  if (denied) {
    const detail = denied[2].trim() || 'write refused';
    throw withProbe(new WorkerSandboxError(kind, denied[1], detail, role), detail);
  }
  if (!/^writable$/m.test(output)) {
    const detail = `the sandbox probe reported nothing: ${output.trim().slice(0, 200) || 'no output'}`;
    throw withProbe(new WorkerSandboxError(kind, paths.join(', '), detail, role), detail);
  }
  return { runtime: kind, sandbox: sandbox?.mode(launch.args) ?? null, verified: paths };
}

/**
 * A required command that failed because the environment refused a write, not because of the
 * item: the path and the refusal, read from the error's own text. Null for any other failure.
 */
const refusal = /(Read-only file system|Permission denied|Operation not permitted)/;
export function environmentFailure(error: unknown, cwd = process.cwd()): { path: string; detail: string } | null {
  const failure = error as { code?: string; path?: string; message?: string; stderr?: unknown } | null;
  if (failure && ['EROFS', 'EACCES', 'EPERM'].includes(failure.code ?? '') && typeof failure.path === 'string') return { path: resolve(cwd, failure.path), detail: failure.message ?? failure.code! };
  const text = `${failure?.message ?? error ?? ''}\n${failure?.stderr ?? ''}`;
  for (const line of text.split('\n')) {
    const match = /([^\s'"`:]*\/[^\s'"`:]*)['"`]?:?\s*(Read-only file system|Permission denied|Operation not permitted)/.exec(line);
    if (match) return { path: isAbsolute(match[1]) ? match[1] : resolve(cwd, match[1]), detail: line.trim() };
  }
  return refusal.test(text) ? { path: cwd, detail: text.split('\n').find(line => refusal.test(line))!.trim() } : null;
}

/** The blocker a required command records when the environment refused it: the sandbox and the path, never the item. */
export function environmentBlocker(command: string, runtime: string | undefined, failure: { path: string; detail: string }) {
  return `Environment, not the item: the ${runtime || 'worker'} sandbox cannot write ${failure.path}, so required command '${command}' failed: ${failure.detail.slice(0, 300)}. The launcher must grant this path to the worker's sandbox; unblock and relaunch once it does.`;
}
