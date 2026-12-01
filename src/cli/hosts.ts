import { readFileSync, writeFileSync } from 'node:fs';
import { defineCommands } from './registry.js';

/** GY-3407: lend a spare machine's compute, nothing else; merge trials send it test shards (GY-3412). */
export const hostCommands = defineCommands([{
  name: 'host',
  help: [
    '  host add YOU@HOST             Prepare the host over SSH (runs from Lead or terminal; sudo password asked',
    '                                only when root setup is needed — first time, an old helper that cannot self-update,',
    '                                or a stopped Docker unit): an unprivileged gy-compute user with rootless Docker,',
    '                                whose key may only run graphyard-host-shim; then record and probe it. Again: a no-op',
    '  host add gy-compute@HOST[:PORT]  Record a prepared host after checking it answers only through the shim,',
    '  host add ALIAS                as neither root nor the docker group; Workers lists it (away when unreachable).',
    '                                Warns when your own account logs into it unattended on port 22',
    '  host share HOST PUBLIC-KEY    Let another install\'s ssh-ed25519 key use this prepared host, no root needed;',
    '  host unshare HOST PUBLIC-KEY  then run host add there. Unshare removes that key',
    '  host join --url URL [--token-file FILE]',
    '                                Discover build machines from a trusted Lead machine and add this machine\'s key',
    '                                with no sudo',
    '  host prepare                  Print the one-time sudo script, for a host with no SSH login',
    '  host sessions USER@HOST N     Let the host run N agent sessions at once (0: test shards only).',
    '                                Builders start there first; each login is handed over per session',
    '                                in memory and never written to the host\'s disk',
    '  host login-home serve [--bind IP] [--port N] [--host HOST] [--token-file FILE] [--home DIR]... [--install]',
    '                                Serve this machine\'s agent logins to linked Lead machines over the tailnet',
    '                                (defaults: hostname, ~/.config/mainworks/login-home.token auto-created 0600,',
    '                                standard agent homes, port 4395, bind 127.0.0.1; --install writes and starts',
    '                                a persistent systemd user unit)',
    '  host login-home run --url URL --host HOST --account NAME --home DIR [--token-file FILE] [--home-var VAR] -- COMMAND ARGS',
    '                                Run one command with an account login borrowed in memory from the login home',
    '  host remove USER@HOST         Stop reading the host',
    '  host list                     The recorded hosts, and whether turbo or boost is off on each',
  ],
  readsConnection: () => false,
  async run(context) {
    const [target] = context.args;
    if ((context.id === 'share' || context.id === 'unshare') && target && context.args[1]) {
      const { readHosts, shareHost } = await import('../hosts.js');
      // HOST may be a recorded target or its host name; an unrecorded name means gy-compute there.
      const host = (await readHosts()).find(entry => entry.target === target || entry.target.replace(/^.*@/, '').replace(/:\d+$/, '') === target)?.target ?? (target.includes('@') ? target : `gy-compute@${target}`);
      const remove = context.id === 'unshare', name = await shareHost(host, context.args.slice(1).join(' '), { remove });
      console.log(remove ? `Unshared ${host} from ${name}.` : `Shared ${host} with ${name}: that install can now run mainworks host add ${host}.`);
      return;
    }
    const [{ addHost, hostBench, hostPrepareScript, localPublicKey, probeHost, readHosts, removeHost, sessionHelperProblem, setHostSessions, sessionCooldown, syncClusterHosts }, { runRemoteSession }, { createLoginHomeClient, defaultLoginHomeDirs, defaultLoginHomeTokenFile, ensureLoginHomeTokenFile, injectMemoryHomeIntoBwrap, loginHomeUnitContent, startLoginHomeServer, withBorrowedLogin }, { stripHostAdd }, { setting }, { loadMasterConfig }] = await Promise.all([
      import('../hosts.js'), import('../remote-session.js'), import('../login-home.js'), import('../model/machine-load.js'), import('../setting.js'), import('../master/config.js'),
    ]);
    const currentFactory = async () => setting('REPOSITORY') ?? (await loadMasterConfig(process.cwd()).catch(() => null))?.repository ?? undefined;
    if (context.id === 'prepare') {
      process.stdout.write(hostPrepareScript(await localPublicKey()));
    } else if (context.id === 'add' && target) {
      const result = await addHost(target, { factory: await currentFactory() });
      console.log('matched' in result && result.matched ? `${target} is the machine already added as ${result.matched}: kept that one entry.`
        : result.added ? `Added ${result.target}: ${result.probe?.cores ?? '?'} cores, rootless Docker answers through the shim. Workers lists it from the loop's next cycle, and merge trials send it test shards.`
        : 'prepared' in result ? (result.prepared ? `${result.target} is already prepared and added: nothing to do.` : `Updated ${result.target}'s helper to this release.`)
        : `${target} is already added.`);
      const operator = result.added ? result.operator : null;
      if (operator) console.log(operator.unattended
        ? `Warning: ${operator.login} logs in unattended on port 22, so anything running as you here can open a shell there. If it is Tailscale SSH, set every ssh rule reaching that host to action check in your tailnet policy.`
        : `Tailnet check: ${operator.login} does not log in unattended on port 22.`);
    } else if (context.id === 'sessions' && target && context.args[1] !== undefined) {
      await setHostSessions(target, Number(context.args[1]));
      console.log(Number(context.args[1]) ? `${target} takes up to ${Number(context.args[1])} agent sessions at once from the loop's next dispatch.` : `${target} takes test shards only.`);
    } else if (context.id === 'session' && target) {
      // The worker launcher's own form under watch: host session TARGET [--home DIR]… [--env NAME]… [--confine JSON] --cli PATH -- RUNTIME ARGS…
      const separator = context.args.indexOf('--'), flags = context.args.slice(1, separator);
      const values = (flag: string) => flags.flatMap((word, index) => word === flag && flags[index + 1] ? [flags[index + 1]!] : []);
      const cli = values('--cli')[0];
      if (separator < 0 || !cli || !context.args[separator + 1]) throw new Error('Usage: mainworks host session USER@HOST [--home DIR]... [--env NAME]... --cli PATH -- COMMAND ARGS');
      const env = Object.fromEntries(values('--env').flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
      const confine = values('--confine')[0];
      const local = values('--local')[0], record = values('--record')[0], noLocal = flags.includes('--no-local');
      const lhUrl = values('--login-home-url')[0], lhHost = values('--login-home-host')[0], lhAccount = values('--login-home-account')[0], lhTokenFile = values('--login-home-token-file')[0];
      const homes = values('--home');
      const lhDir = values('--login-home-dir')[0] ?? homes[0];
      const lhHomeVar = values('--login-home-var')[0];
      const lhFactory = values('--factory')[0];
      const loginHome = lhUrl && lhHost && lhAccount && lhTokenFile && lhDir
        ? { client: createLoginHomeClient({ url: lhUrl, host: lhHost, token: readFileSync(lhTokenFile, 'utf8').trim() }), account: lhAccount, home: lhDir, sessionId: values('--session-id')[0] ?? `session-${process.pid}`, holder: values('--holder')[0] ?? 'lead', conversation: values('--conversation')[0], ...(lhFactory ? { factory: lhFactory } : {}), ...(lhHomeVar ? { homeVariable: lhHomeVar } : {}) }
        : undefined;
      process.exitCode = await runRemoteSession({ target, worktree: process.cwd(), homes: loginHome ? [] : homes, ...(loginHome ? { loginHome } : {}), cli, argv: context.args.slice(separator + 1), env, confine: confine ? JSON.parse(confine) as string[] : [], ...(local ? { localArgv: JSON.parse(local) as string[] } : {}), ...(noLocal ? { noLocal: true } : {}), onLocal: () => {
        if (record) {
          const session = JSON.parse(readFileSync(record, 'utf8'));
          delete session.host;
          writeFileSync(record, JSON.stringify(session), { mode: 0o600 });
        }
      } });
    } else if (context.id === 'login-home' && target === 'serve') {
      const { homedir, hostname } = await import('node:os');
      const { mkdirSync } = await import('node:fs');
      const { join } = await import('node:path');
      const flags = context.args.slice(1);
      const val = (flag: string) => { const at = flags.indexOf(flag); return at >= 0 ? flags[at + 1] : undefined; };
      const all = (flag: string) => flags.flatMap((word, index) => word === flag && flags[index + 1] ? [flags[index + 1]!] : []);
      const host = val('--host') ?? hostname();
      const tokenResult = ensureLoginHomeTokenFile(val('--token-file') ?? defaultLoginHomeTokenFile());
      const homes = all('--home');
      const allowedHomes = homes.length ? homes : defaultLoginHomeDirs();
      const bind = val('--bind') ?? '127.0.0.1';
      const port = Number(val('--port') ?? 4395);
      if (flags.includes('--install')) {
        const { execFileSync } = await import('node:child_process');
        const unitDir = join(homedir(), '.config', 'systemd', 'user');
        mkdirSync(unitDir, { recursive: true, mode: 0o700 });
        const unitFile = join(unitDir, 'mainworks-login-home.service');
        writeFileSync(unitFile, loginHomeUnitContent({ execPath: process.execPath, cliPath: process.argv[1]!, host, tokenFile: tokenResult.path, homes: allowedHomes, bind, port }), { mode: 0o644 });
        execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
        execFileSync('systemctl', ['--user', 'enable', '--now', 'mainworks-login-home.service'], { stdio: 'inherit' });
        console.log(`Installed and started mainworks-login-home.service (${host}) on http://${bind}:${port}. Token file: ${tokenResult.path}${tokenResult.created ? ' (created mode 0600)' : ''}.`);
        return;
      }
      const started = await startLoginHomeServer({ host, token: tokenResult.token, allowedHomes, bind, port });
      console.log(`Login home (${host}) serving on ${started.url}. Token file: ${tokenResult.path}${tokenResult.created ? ' (created mode 0600)' : ''}.`);
      await new Promise<void>(resolve => {
        const stop = () => { void started.close().then(() => resolve()); };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    } else if (context.id === 'login-home' && target === 'run') {
      const { spawn } = await import('node:child_process');
      const separator = context.args.indexOf('--'), flags = context.args.slice(1, separator);
      const val = (flag: string) => { const at = flags.indexOf(flag); return at >= 0 ? flags[at + 1] : undefined; };
      const url = val('--url'), host = val('--host'), account = val('--account'), home = val('--home'), tokenFile = val('--token-file') ?? defaultLoginHomeTokenFile(), homeVar = val('--home-var'), factory = val('--factory');
      const command = context.args[separator + 1], args = context.args.slice(separator + 2);
      if (separator < 0 || !url || !host || !account || !home || !command) throw new Error('Usage: mainworks host login-home run --url URL --host HOST --account NAME --home DIR [--token-file FILE] [--home-var VAR] -- COMMAND ARGS');
      const client = createLoginHomeClient({ url, host, token: readFileSync(tokenFile, 'utf8').trim() });
      process.exitCode = await withBorrowedLogin(client, { account, home, sessionId: val('--session-id') ?? `session-${process.pid}`, holder: val('--holder') ?? 'lead', conversation: val('--conversation'), ...(factory ? { factory } : {}) }, ({ memoryHome }) => new Promise<number>((resolve, reject) => {
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const [k, v] of Object.entries(env)) if (v === home) env[k] = memoryHome;
        if (homeVar) env[homeVar] = memoryHome;
        const spawnArgs = injectMemoryHomeIntoBwrap(command, args, memoryHome, homeVar);
        const child = spawn(command, spawnArgs, { stdio: 'inherit', env });
        const forward = (signal: NodeJS.Signals) => { try { child.kill(signal); } catch {} };
        process.on('SIGTERM', forward);
        process.on('SIGINT', forward);
        const cleanup = () => { process.off('SIGTERM', forward); process.off('SIGINT', forward); };
        child.on('error', error => { cleanup(); reject(error); });
        child.on('close', code => { cleanup(); resolve(code ?? 1); });
      }));
    } else if (context.id === 'join') {
      const flags = context.args;
      const val = (flag: string) => { const at = flags.indexOf(flag); return at >= 0 ? flags[at + 1] : undefined; };
      const url = val('--url') ?? (target && !target.startsWith('--') ? target : undefined);
      if (!url) throw new Error('Usage: mainworks host join --url URL [--token-file FILE]');
      const tokenFile = val('--token-file') ?? defaultLoginHomeTokenFile();
      const token = readFileSync(tokenFile, 'utf8').trim();
      const result = await syncClusterHosts({ url, token, force: flags.includes('--force'), factory: await currentFactory() });
      const added = result.joined.filter(entry => entry.added).map(entry => entry.target);
      const failed = result.joined.filter(entry => !entry.added);
      console.log(result.hosts.length
        ? `Cluster hosts (${result.hosts.length}): ${result.hosts.map(h => h.target).join(', ')}${added.length ? ` (joined ${added.join(', ')})` : ''}${failed.length ? ` (failed: ${failed.map(f => `${f.target}: ${f.error}`).join('; ')})` : ''}.`
        : 'No build machines listed on that Lead machine.');
    } else if (context.id === 'remove' && target) {
      console.log((await removeHost(target)).removed ? `Removed ${target}.` : `${target} was not added.`);
    } else if (context.id === 'list' || !context.id) {
      const hosts = await readHosts();
      const lines = await Promise.all(hosts.map(async host => {
        const [problem, probe, cooldown, bench] = await Promise.all([host.sessions ? sessionHelperProblem(host.target) : null, probeHost(host.target), sessionCooldown(host.target), hostBench(host.target)]);
        // GY-4008: whether turbo or boost is off there now; nothing on a CPU with neither or a host not answering.
        const turbo = probe.ok && probe.turboOff !== null ? `, turbo ${probe.turboOff ? 'off' : 'on'}` : '';
        const limit = typeof host.hotCelsius === 'number' ? `, heat limit ${host.hotCelsius}°C` : '';
        const cleanProblem = problem ? stripHostAdd(problem) : null;
        return `${host.target}  added ${host.addedAt}${limit}${turbo}${bench ? `, benched until ${bench.until}: ${bench.reason}` : ''}${cooldown ? `, sessions paused until ${cooldown.until}: ${cooldown.reason}` : ''}${host.sessions && !cooldown ? (cleanProblem ? `, set to ${host.sessions} sessions but takes none: ${cleanProblem}` : `, takes ${host.sessions} sessions`) : ''}`;
      }));
      console.log(hosts.length ? lines.join('\n') : 'No host added: this machine runs all work. Add one with mainworks host add YOU@HOST.');
    } else throw new Error('Usage: mainworks host add USER@HOST[:PORT] | host add ALIAS | host share HOST PUBLIC-KEY | host unshare HOST PUBLIC-KEY | host prepare | host sessions USER@HOST N | host remove USER@HOST | host list');
  },
}]);
