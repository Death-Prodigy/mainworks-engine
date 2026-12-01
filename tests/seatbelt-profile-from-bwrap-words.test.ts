// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { pathToFileURL } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';
import { canonical, sandboxExec, seatbeltPlan } from '../bin/seatbelt.mjs';
import { socketConfinementWords } from '../src/master/socket-confinement.js';
import { bwrapOnPath, coordinatorConfinement, coordinatorConfinementRefusal, macosBwrap } from '../src/master/confinement.js';
import { headlessConfinementWrapper, sessionConfinement } from '../src/master/launch.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });

function gitFixture(base: string) {
  const root = join(base, 'repo');
  mkdirSync(root, { recursive: true });
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  writeFileSync(join(root, 'README.md'), 'hello\n');
  git(root, 'add', 'README.md');
  git(root, 'commit', '-m', 'init');
  const worktree = join(base, 'worktree');
  git(root, 'worktree', 'add', '-b', 'graphyard/gy-4523-test', worktree, 'HEAD');
  return { root: realpathSync(root), worktree: realpathSync(worktree) };
}

test('unit:seatbelt-profile-from-bwrap-words — Seatbelt profile translates bwrap words, confines darwin sessions, and no setting turns confinement off', async () => {
  const root = realpathSync(await temporaryDirectory('seatbelt-plan'));
  const scratch = join(root, 'scratch');
  const operatorConfig = join(root, 'config');
  const operatorLogin = join(root, 'operator-claude');
  const own = join(operatorConfig, 'own');
  const maskedFile = join(root, 'netrc');
  const blank = join(root, 'masked');
  const checkout = join(root, 'checkout');
  const work = join(root, 'work');
  for (const path of [scratch, operatorLogin, own, checkout, work]) mkdirSync(path, { recursive: true });
  writeFileSync(maskedFile, 'machine github.com login op password secret\n');
  writeFileSync(blank, '');

  // 1. Fixed bwrap argument list -> Seatbelt profile on Linux without sandbox-exec.
  assert.equal(sandboxExec, '/usr/bin/sandbox-exec');
  const fixedArgv = [
    '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--bind', scratch, '/tmp', '--bind', scratch, '/var/tmp',
    '--dir', '/tmp/home', '--setenv', 'HOME', '/tmp/home',
    '--perms', '0111', '--tmpfs', operatorConfig,
    '--perms', '0111', '--tmpfs', operatorLogin,
    '--ro-bind', blank, maskedFile,
    '--ro-bind', checkout, checkout,
    '--bind', own, own,
    '--bind', work, work,
    '--chdir', work,
    '--', ...socketConfinementWords([work]), 'claude', '--print',
  ];
  const plan = seatbeltPlan(fixedArgv, { PATH: '/usr/bin', HOME: scratch });
  const keychains = canonical(join(userInfo().homedir, 'Library', 'Keychains'));
  const loginKeychain = canonical(join(userInfo().homedir, 'Library', 'Keychains', 'login.keychain-db'));
  assert.ok(loginKeychain.startsWith(`${keychains}/`), '~/Library/Keychains/login.keychain-db is covered by the denied Keychains subpath');
  const keychainDenial = `(deny file-read* file-write* (subpath ${JSON.stringify(keychains)}))`;

  assert.deepEqual(plan.command, ['claude', '--print'], 'Landlock socket words are consumed and the command is kept');
  assert.equal(plan.environment.HOME, join(scratch, 'home'), 'HOME moves into the scratch bound at /tmp');
  assert.equal(plan.environment.CLAUDE_CODE_TMPDIR, scratch, 'Claude Code keeps its temp folder in scratch');
  assert.ok(existsSync(join(scratch, 'home')), '--dir creates the directory where it lands in scratch');
  assert.equal(plan.cwd, work);

  const order = (rule: string) => {
    const at = plan.profile.lastIndexOf(rule);
    assert.ok(at >= 0, `profile holds ${rule}`);
    return at;
  };
  assert.ok(order('(deny file-write* (subpath "/"))') < order('(allow file-write* (literal "/dev/null")'), '/dev stays writable after the read-only root');
  assert.ok(order(`(deny file-write* (subpath "${checkout}"))`) >= 0, 'coordinator checkout is read-only');
  assert.ok(order(`(allow file-read* file-write* (subpath "${work}"))`) > order(`(deny file-write* (subpath "${checkout}"))`), 'worktree is writable');
  assert.ok(order(`(allow file-read* file-write* (subpath "${scratch}"))`) >= 0, 'scratch is writable');
  assert.ok(order(`(deny file-read* file-write* (subpath "${operatorConfig}"))`) < order(`(allow file-read* file-write* (subpath "${own}"))`), 'own credential path is re-exposed after its mask');
  assert.ok(order(`(deny file-read* file-write* (subpath "${operatorLogin}"))`) >= 0, 'operator agent login is denied');
  assert.ok(order(`(deny file-read* file-write* (subpath "${maskedFile}"))`) >= 0, 'masked credential file is denied');
  assert.ok(order(keychainDenial) > order('(allow file-read* (subpath "/"))'), 'host Keychain files are denied after the readable root, regardless of session HOME');
  assert.ok(order(keychainDenial) > order(`(allow file-read* file-write* (subpath "${scratch}"))`), 'Keychain denial follows writable grants');
  assert.match(plan.profile, /\(deny job-creation\)/);
  assert.match(plan.profile, /\(deny appleevent-send\)/);
  assert.match(plan.profile, /\(deny lsopen\)/);
  assert.match(plan.profile, /\(deny mach-lookup \(global-name "com\.apple\.SecurityServer"\) \(global-name "com\.apple\.securityd\.xpc"\) \(global-name "com\.apple\.security\.agent"\)\)/, 'login Keychain services are denied');
  assert.match(plan.profile, /\(deny signal\)/);
  assert.match(plan.profile, /\(allow signal \(target same-sandbox\)\)/);
  assert.match(plan.profile, new RegExp(`require-not \\(require-any \\(remote unix-socket \\(path-literal "/private/var/run/mDNSResponder"\\)\\).*subpath "${work.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  assert.throws(() => seatbeltPlan(['--no-such-option', 'x']), /Unknown option --no-such-option/);

  // 2. Darwin host wiring uses bin/macos/bwrap and translates real coordinatorConfinement output.
  assert.ok(macosBwrap.endsWith('/bin/macos/bwrap'), 'macosBwrap points to bin/macos/bwrap');
  accessSync(macosBwrap, constants.X_OK);
  // Exercise the executable through its sandbox-exec handoff without needing macOS on this host.
  const handoff = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    process.execve = (file, args, env) => process.stdout.write(JSON.stringify({ file, args, env }));
    process.argv = ['node', ${JSON.stringify(macosBwrap)}, ...${JSON.stringify(fixedArgv.slice(0, fixedArgv.indexOf('--') + 1))}, '/usr/bin/true'];
    await import(${JSON.stringify(pathToFileURL(macosBwrap).href)});
  `], { encoding: 'utf8', env: { ...process.env, HOME: scratch } }));
  assert.equal(handoff.file, sandboxExec);
  assert.equal(handoff.args[1], '-p');
  assert.ok(handoff.args[2].includes(keychainDenial), 'real bwrap entrypoint sends the Keychain denial to sandbox-exec');
  assert.equal(handoff.args[3], '/usr/bin/true');
  assert.equal(handoff.env.HOME, join(scratch, 'home'));

  if (process.platform === 'linux') {
    assert.equal(bwrapOnPath({ PATH: '' }, 'darwin'), null, 'darwin without /usr/bin/sandbox-exec returns null');
  }

  const repoBase = realpathSync(await temporaryDirectory('seatbelt-repo'));
  const { root: repoRoot, worktree } = gitFixture(repoBase);
  const credentialMask = {
    configHome: operatorConfig,
    extraPaths: [],
    own: [own],
    cli: [],
    hostPaths: [operatorLogin, maskedFile],
  };

  assert.equal(await coordinatorConfinementRefusal({ kind: 'claude', args: [], coordinatorRoot: repoRoot, sessionDirectory: worktree, platform: 'darwin', bwrap: macosBwrap, mountNamespaceWorks: true }), null, 'darwin with Seatbelt is accepted');
  const darwinMissing = await coordinatorConfinementRefusal({ kind: 'claude', args: [], coordinatorRoot: repoRoot, sessionDirectory: worktree, platform: 'darwin', bwrap: null });
  assert.match(darwinMissing ?? '', /sandbox-exec \(Seatbelt\) is missing.*never starts a session unconfined/);

  const darwinConfinement = await coordinatorConfinement({
    kind: 'claude', args: [], coordinatorRoot: repoRoot, sessionDirectory: worktree,
    platform: 'darwin', bwrap: macosBwrap, mountNamespaceWorks: true, credentialMask, maskProbe: null,
  });
  assert.ok(darwinConfinement, 'darwin confinement is built');
  assert.equal(darwinConfinement.mechanism, 'read-only-mount');
  assert.equal(darwinConfinement.wrapper[0], macosBwrap);

  const livePlan = seatbeltPlan([...darwinConfinement.wrapper.slice(1), 'claude', '--print'], { PATH: '/usr/bin' });
  assert.match(livePlan.profile, new RegExp(`\\(deny file-write\\* \\(subpath "${repoRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\)\\)`));
  assert.match(livePlan.profile, new RegExp(`\\(allow file-read\\* file-write\\* \\(subpath "${worktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\)\\)`));
  assert.match(livePlan.profile, new RegExp(`\\(deny file-read\\* file-write\\* \\(subpath "${operatorLogin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\)\\)`));
  assert.ok(livePlan.profile.includes(keychainDenial), 'real coordinator wrapper denies host Keychain files');
  assert.match(livePlan.profile, /\(deny mach-lookup \(global-name "com\.apple\.SecurityServer"\)/);

  // Linux confinement stays unchanged.
  const linuxConfinement = await coordinatorConfinement({
    kind: 'claude', args: [], coordinatorRoot: repoRoot, sessionDirectory: worktree,
    platform: 'linux', bwrap: '/usr/bin/bwrap', mountNamespaceWorks: true, credentialMask, maskProbe: null,
  });
  assert.ok(linuxConfinement);
  assert.equal(linuxConfinement.wrapper[0], '/usr/bin/bwrap');

  // 3. No setting turns session confinement off.
  await withEnv({ MAINWORKS_SANDBOX: 'off', GRAPHYARD_SANDBOX: 'off', MAINWORKS_HOST_LOGINS: 'on' }, async () => {
    assert.ok(await coordinatorConfinementRefusal({ kind: 'claude', args: [], coordinatorRoot: repoRoot, sessionDirectory: worktree, platform: 'win32', bwrap: 'bwrap' }), 'unsupported platform is still refused even with MAINWORKS_SANDBOX=off');
    assert.ok(await coordinatorConfinementRefusal({ kind: 'claude', args: [], coordinatorRoot: repoRoot, sessionDirectory: worktree, platform: 'linux', bwrap: null }), 'missing bwrap is still refused even with MAINWORKS_SANDBOX=off');
    const stillConfined = await coordinatorConfinement({
      kind: 'claude', args: [], coordinatorRoot: repoRoot, sessionDirectory: worktree,
      platform: 'linux', bwrap: '/usr/bin/bwrap', mountNamespaceWorks: true, credentialMask, maskProbe: null,
    });
    assert.ok(stillConfined && stillConfined.wrapper[0] === '/usr/bin/bwrap', 'coordinatorConfinement never turns off');
    const missingRepo = join(repoBase, 'not-a-repo');
    const missingGit = await coordinatorConfinementRefusal({
      kind: 'claude', args: [], coordinatorRoot: missingRepo, sessionDirectory: missingRepo,
      platform: 'linux', bwrap: '/usr/bin/bwrap', mountNamespaceWorks: true,
    });
    assert.match(missingGit ?? '', /not a git repository.*never starts a session unconfined/,
      'a missing checkout is refused even when namespaces work');
    await assert.rejects(
      () => sessionConfinement('claude', [], { directory: missingRepo, maskProbe: null }, missingRepo),
      /never starts a session unconfined/,
      'sessionConfinement never turns off on MAINWORKS_SANDBOX=off',
    );
    assert.throws(() => headlessConfinementWrapper(missingRepo, missingRepo, '/usr/bin/bwrap'),
      /not a git repository.*never starts a session unconfined/,
      'the synchronous headless launcher refuses the same missing Git metadata');
    mkdirSync(missingRepo, { recursive: true });
    assert.equal(await coordinatorConfinementRefusal({
      kind: 'claude', args: [], coordinatorRoot: missingRepo, sessionDirectory: missingRepo,
      platform: 'linux', bwrap: '/usr/bin/bwrap', mountNamespaceWorks: true,
    }), null, 'Linux can confine an existing directory before Git initialization');
    assert.ok(headlessConfinementWrapper(missingRepo, missingRepo, '/usr/bin/bwrap').includes('--ro-bind'),
      'headless sessions keep their read-only wrapper before Git initialization');
    git(missingRepo, 'init', '-b', 'main');
    assert.equal(await coordinatorConfinementRefusal({
      kind: 'claude', args: [], coordinatorRoot: missingRepo, sessionDirectory: missingRepo,
      platform: 'linux', bwrap: '/usr/bin/bwrap', mountNamespaceWorks: true,
    }), null, 'initializing the checkout repairs the refusal without changing the off settings');
  });
});
