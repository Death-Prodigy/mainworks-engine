// macOS session confinement: the bubblewrap words every Mainworks launcher builds, applied with
// Seatbelt (sandbox-exec). Linux runs bwrap itself; on macOS `bin/macos/bwrap` runs this file, so
// every caller builds one platform-neutral word list and nothing else changes.
//
// Mount semantics map onto Seatbelt's last-matching-rule-wins order:
//   --ro-bind / /         the host is readable, never writable
//   --bind P P            P readable and writable, its Unix sockets reachable
//   --ro-bind P P         P readable, unwritable, its Unix sockets reachable
//   --tmpfs P             P unreadable, unwritable, no socket under it reachable; a path named
//                         inside it (HOME, --dir, --chdir) moves to a private scratch folder
//   --bind S D (S != D)   D hidden; S writable, and every path named inside D moves into S
//   --ro-bind S D         D hidden (a masked file or socket)
// The Linux socket confinement (socket-confinement.ts, Landlock) after `--` becomes one rule:
// Unix sockets resolve only under its listed paths, and mDNSResponder (macOS name resolution).
// A PID namespace becomes: signals reach only the session's own processes. Launchd job creation,
// Apple Events and LaunchServices opens are refused, so no command starts a helper outside.
// The login Keychain is unreachable: its files and securityd services are denied.
// Not hidden on macOS: other same-user processes' arguments and environment (KERN_PROCARGS2).
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const sandboxExec = '/usr/bin/sandbox-exec';
const flags0 = new Set(['--unshare-all', '--share-net', '--unshare-user', '--unshare-user-try', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup', '--unshare-cgroup-try', '--die-with-parent', '--new-session', '--as-pid-1', '--disable-userns', '--assert-userns-disabled']);
const flags1 = new Set(['--proc', '--mqueue', '--perms', '--size', '--uid', '--gid', '--hostname', '--cap-add', '--cap-drop', '--remount-ro', '--exec-label', '--file-label', '--seccomp', '--add-seccomp-fd', '--userns', '--userns2', '--pidns', '--info-fd', '--json-status-fd', '--block-fd', '--userns-block-fd', '--sync-fd', '--lock-file', '--argv0']);

const within = (path, parent) => path === parent || parent === '/' || path.startsWith(`${parent}${sep}`);
/** The path as Seatbelt sees it: symlinks of its nearest existing ancestor resolved (/tmp is /private/tmp). */
export function canonical(path) {
  const absolute = resolve(path);
  for (let at = absolute, rest = ''; ; rest = rest ? join(basename(at), rest) : basename(at), at = dirname(at)) {
    try { const real = realpathSync(at); return rest ? join(real, rest) : real; } catch { if (dirname(at) === at) return absolute; }
  }
}
const quote = path => `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Seatbelt's form of a bwrap invocation: the profile, the environment, the working directory and
 * the command (the words after `--`, the socket confinement consumed). Pure but for the scratch
 * folders a path named inside a hidden one needs, which it creates.
 */
export function seatbeltPlan(argv, env = process.env, scratchRoot = () => mkdtempSync(join(canonical(tmpdir()), 'mainworks-tmpfs-'))) {
  /** Mounts in order: { at, kind: 'bind'|'ro'|'hide'|'move', from? } with `at` canonical. */
  const mounts = [], setenv = new Map(), unset = new Set(), dirs = [], links = [];
  let clear = false, chdir = null, command = [];
  const scratch = new Map();
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    const take = n => { if (i + n >= argv.length) throw new Error(`bwrap: ${word} takes ${n} argument${n > 1 ? 's' : ''}`); const values = argv.slice(i + 1, i + 1 + n); i += n; return values; };
    if (word === '--') { command = argv.slice(i + 1); break; }
    if (!word.startsWith('--')) { command = argv.slice(i); break; }
    if (flags0.has(word)) continue;
    if (flags1.has(word)) { take(1); continue; }
    switch (word) {
      case '--bind': case '--bind-try': case '--dev-bind': case '--dev-bind-try': case '--ro-bind': case '--ro-bind-try': {
        const [from, to] = take(2);
        if (word.endsWith('-try') && !existsSync(from)) break;
        const ro = word.startsWith('--ro-bind'), at = canonical(to), source = canonical(from);
        if (source === at) mounts.push({ at, kind: ro ? 'ro' : 'bind' });
        else if (!ro && isDirectory(source)) mounts.push({ at, kind: 'move', from: source });
        else mounts.push({ at, kind: 'hide', from: source });
        break;
      }
      case '--dev': take(1); mounts.push({ at: '/dev', kind: 'dev' }); break;
      case '--tmpfs': mounts.push({ at: canonical(take(1)[0]), kind: 'hide' }); break;
      case '--dir': dirs.push(take(1)[0]); break;
      case '--symlink': take(2); break; // the target the link names is exposed by its own bind
      case '--setenv': { const [name, value] = take(2); setenv.set(name, value); unset.delete(name); break; }
      case '--unsetenv': { const [name] = take(1); unset.add(name); setenv.delete(name); break; }
      case '--clearenv': clear = true; setenv.clear(); break;
      case '--chdir': chdir = take(1)[0]; break;
      default: throw new Error(`bwrap: Unknown option ${word}`);
    }
  }
  // Where a path the command names lives on the host: under the last mount that covers it.
  const place = path => {
    const at = canonical(path);
    for (let index = mounts.length - 1; index >= 0; index--) {
      const mount = mounts[index];
      if (!within(at, mount.at)) continue;
      if (mount.kind === 'move') return join(mount.from, relative(mount.at, at));
      if (mount.kind === 'hide' && !mount.from) {
        if (!scratch.has(index)) scratch.set(index, scratchRoot());
        return join(scratch.get(index), relative(mount.at, at));
      }
      return at;
    }
    return at;
  };
  const value = text => isAbsolute(text) ? place(text) : text;
  // An inherited path inside a hidden or moved folder (HOME under `--tmpfs $HOME`) lands where bwrap
  // would put it: the empty writable folder, not the hidden host one; every other value is kept as is.
  const inherited = text => {
    if (!text || !text.split(delimiter).every(isAbsolute)) return text;
    const parts = text.split(delimiter), placed = parts.map(value);
    return placed.some((path, index) => path !== canonical(parts[index])) ? placed.join(delimiter) : text;
  };
  const environment = clear ? {} : Object.fromEntries(Object.entries(env).map(([name, text]) => [name, inherited(text)]));
  for (const name of unset) delete environment[name];
  for (const [name, text] of setenv) environment[name] = text.split(delimiter).every(isAbsolute) && text ? text.split(delimiter).map(value).join(delimiter) : text;
  for (const dir of dirs) { const host = place(dir); if (host !== canonical(dir)) mkdirSync(host, { recursive: true }); }
  // A literal /tmp cannot be redirected on macOS. Claude Code writes its per-user folder under the
  // literal /tmp (where the host's own /tmp/claude-<uid> stands, hidden), unless told otherwise.
  const privateTmp = place('/tmp');
  if (privateTmp !== canonical('/tmp') && !environment.CLAUDE_CODE_TMPDIR) environment.CLAUDE_CODE_TMPDIR = privateTmp;
  // A folder bound into a moved one (the antigravity login home under the scratch HOME) is linked there.
  for (const mount of mounts) if (mount.kind === 'move') {
    const earlier = mounts.slice(0, mounts.indexOf(mount));
    const parent = [...earlier].reverse().find(other => other.kind === 'move' && within(mount.at, other.at) && other.at !== mount.at);
    if (parent) links.push([mount.from, join(parent.from, relative(parent.at, mount.at))]);
  }
  for (const [target, link] of links) { if (!existsSync(link)) { mkdirSync(dirname(link), { recursive: true }); symlinkSync(target, link); } }

  const socket = parseSocketConfinement(command);
  if (socket) command = socket.command;
  const devices = '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/fd/"))';
  // A path bound back inside a hidden one stays reachable: its ancestors answer stat, as bwrap's mount points do.
  const ancestors = path => { const list = []; for (let at = dirname(path); at !== dirname(at); at = dirname(at)) list.push(`(literal ${quote(at)})`); return list.length ? [`(allow file-read-metadata ${list.join(' ')})`] : []; };
  const rules = [
    '(version 1)', '(allow default)',
    '(deny file-write*)', devices,
    '(deny job-creation)', '(deny appleevent-send)', '(deny lsopen)',
    // The login Keychain holds the operator's own secrets (gh, git, every app's): a session never
    // reaches it, as Linux sessions never reach the keyring. A runtime keeps its own login in its
    // own folder instead (Claude Code writes .credentials.json when the Keychain is unavailable).
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.security.agent"))',
    '(deny signal)', '(allow signal (target same-sandbox))',
  ];
  for (const mount of mounts) {
    const at = quote(mount.at);
    if (mount.kind === 'dev') { rules.push(devices); continue; }
    if (mount.kind === 'bind' || mount.kind === 'ro') rules.push(...ancestors(mount.at));
    if (mount.kind === 'move') rules.push(...ancestors(mount.from), `(allow file-read-metadata (literal ${at}))`);
    if (mount.kind === 'bind') rules.push(`(allow file-read* file-write* (subpath ${at}))`, `(allow network-outbound (remote unix-socket (subpath ${at})))`);
    else if (mount.kind === 'ro') rules.push(`(allow file-read* (subpath ${at}))`, `(deny file-write* (subpath ${at}))`, `(allow network-outbound (remote unix-socket (subpath ${at})))`);
    else {
      if (mount.at !== '/') rules.push(`(deny file-read* file-write* (subpath ${at}))`, `(deny network-outbound (remote unix-socket (subpath ${at})))`);
      if (mount.kind === 'move') rules.push(`(allow file-read* file-write* (subpath ${quote(mount.from)}))`, `(allow network-outbound (remote unix-socket (subpath ${quote(mount.from)})))`);
    }
  }
  scratch.forEach(folder => rules.push(...ancestors(folder), `(allow file-read* file-write* (subpath ${quote(folder)}))`));
  if (socket) {
    const allowed = [...new Set([...socket.writable.map(place), ...socket.sockets.map(canonical)])];
    rules.push(`(deny network-outbound (require-all (remote unix-socket) (require-not (require-any (remote unix-socket (path-literal "/private/var/run/mDNSResponder"))${allowed.map(path => ` (remote unix-socket (subpath ${quote(path)}))`).join('')}))))`);
  }
  // Use the host account, not HOME (which launchers redirect to session scratch).
  // Keep this after mount grants so none can re-expose the operator's Keychain files.
  rules.push(`(deny file-read* file-write* (subpath ${quote(canonical(join(userInfo().homedir, 'Library', 'Keychains')))}))`);
  return { profile: rules.join('\n'), environment, cwd: chdir ? place(chdir) : null, command };
}
const isDirectory = path => { try { return statSync(path).isDirectory(); } catch { return false; } };

/** The Landlock socket confinement words socketConfinementWords puts first in the command, read back: the paths it lets sockets resolve under, and the command after it. */
export function parseSocketConfinement(command) {
  if (command[0] !== '/usr/bin/python3' || command[1] !== '-I' || command[2] !== '-S' || command[3] !== '-c' || !String(command[4]).includes('Mainworks socket confinement')) return null;
  const [writable, sockets] = JSON.parse(command[5]);
  const rest = command.slice(6);
  return { writable, sockets, command: rest[0] === '--' ? rest.slice(1) : rest };
}

/** The executable `name` names on PATH, as execvp would find it; null when none. */
const onPath = (name, path) => {
  if (name.includes('/')) return existsSync(name) ? name : null;
  for (const directory of (path ?? '').split(delimiter)) if (directory && existsSync(join(directory, name))) return join(directory, name);
  return null;
};

/** `bwrap ARGS` on macOS: replaces this process with sandbox-exec running the command. */
export function main(argv = process.argv.slice(2)) {
  let plan;
  try { plan = seatbeltPlan(argv); } catch (error) { process.stderr.write(`${String(error.message ?? error).replace(/^(?!bwrap:)/, 'bwrap: ')}\n`); process.exit(1); }
  if (!plan.command.length) { process.stderr.write('bwrap: No command specified\n'); process.exit(1); }
  const program = onPath(plan.command[0], plan.environment.PATH);
  if (!program) { process.stderr.write(`bwrap: execvp ${plan.command[0]}: No such file or directory\n`); process.exit(1); }
  if (plan.cwd) { try { process.chdir(plan.cwd); } catch (error) { process.stderr.write(`bwrap: Can't chdir to ${plan.cwd}: ${error.message}\n`); process.exit(1); } }
  process.execve(sandboxExec, [sandboxExec, '-p', plan.profile, program, ...plan.command.slice(1)], plan.environment);
}
