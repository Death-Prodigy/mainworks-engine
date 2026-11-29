import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { cp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliReleasePath, installLauncherPath, publishCliRelease, sweepCliReleases } from '../src/install/cli-release.js';
import { masterHarness, masterPrompt } from '../src/master/harness.js';
import { masterHandover, masterRequest } from '../src/master/master-session.js';
import { messageCauses } from '../src/daemon/master-stalled-delivery.js';
import { runCycle } from '../src/daemon/cycle.js';
import { emptyDaemonState } from '../src/daemon/state.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { masterConfigSchema, type MasterConfig } from '../src/master/profiles.js';
import { harnessDecision } from './helpers/harness-decision.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const nodeModules = fileURLToPath(new URL('../..', import.meta.resolve('tsx')));
const run = (command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function populateCliTree(directory: string, label: string) {
  await cp(join(repo, 'bin'), join(directory, 'bin'), { recursive: true });
  await mkdir(join(directory, 'src'), { recursive: true });
  await writeFile(join(directory, 'src', 'cli.ts'), `console.log('SERVED ${label} ' + process.argv.slice(2).join(' '));\n`);
  await cp(join(repo, 'package.json'), join(directory, 'package.json'));
  await symlink(nodeModules, join(directory, 'node_modules'));
}

function extractNodeCliPaths(text: string): string[] {
  return [...text.matchAll(/\bnode (\S+)/g)].map(match => match[1]!);
}

test('integration:lead-prompt-cli-survives-deploy — Lead launch, handover and wake prompts name the install\'s stable launcher and still run the served release after deploy and reclaim remove the old release copy', { timeout: 120_000 }, async () => {
  const root = realpathSync(await temporaryDirectory('lead-prompt-cli-survives-deploy'));
  const installDir = join(root, 'install');
  const source = join(root, 'watch-checkout');
  const build = join(installDir, 'deploy', 'build');
  const project = join(root, 'project');
  await mkdir(project, { recursive: true });

  await gitRepo({ root: source });
  const commits: string[] = [];
  for (let index = 1; index <= 3; index += 1) {
    writeFileSync(join(source, 'release.txt'), `release-${index}\n`);
    git(source, 'add', 'release.txt');
    git(source, 'commit', '--quiet', '-m', `release ${index}`);
    commits.push(git(source, 'rev-parse', 'HEAD'));
  }
  const [a, b, c] = commits as [string, string, string];

  for (const directory of [source, build]) {
    await mkdir(join(directory, 'bin'), { recursive: true });
    await cp(join(repo, 'bin'), join(directory, 'bin'), { recursive: true });
  }

  const releaseDir = async (commit: string, readyAt: number) => {
    const target = cliReleasePath(installDir, commit);
    mkdirSync(join(build, '.graphyard', 'cli-releases'), { recursive: true });
    git(source, 'worktree', 'add', '--detach', '--quiet', target, commit);
    await populateCliTree(target, commit);
    mkdirSync(join(target, '.graphyard'), { recursive: true });
    writeFileSync(join(target, '.graphyard', 'cli-ready'), commit);
    utimesSync(join(target, '.graphyard', 'cli-ready'), readyAt, readyAt);
    return target;
  };

  const releaseA = await releaseDir(a, 1_700_000_000);
  await releaseDir(b, 1_700_003_600);
  await releaseDir(c, 1_700_007_200);

  // Publish release A first; the running Lead's config still names release A's versioned path.
  await publishCliRelease(installDir, source, a);
  const stableLauncher = installLauncherPath(installDir);
  assert.ok(existsSync(stableLauncher), 'publishCliRelease writes the install\'s stable launcher');

  const versionedCliA = join(releaseA, 'bin', 'graphyard.mjs');
  const config: MasterConfig = masterConfigSchema.parse({
    version: 1,
    url: 'https://graphyard.example',
    credentialFile: join(installDir, 'tokens', 'owner-project-master.token'),
    cliPath: versionedCliA,
    repository: 'owner/project',
    baseBranch: 'main',
    githubAppId: 1234,
    hostId: 'machine-a',
    masterAgentName: 'graphyard-master-project',
    workers: [],
    run: { intervalSeconds: 20, masterHeartbeatMinutes: 30 },
  });

  // Render Lead launch, handover, and message-wake prompts while release A is current.
  const launchPrompt = masterPrompt(config);
  const handoverPrompt = masterHandover({ work: [], cliPath: config.cliPath });
  const fullRequest = masterRequest(config, handoverPrompt);
  const messagePrompts = messageCauses([
    { id: 1, from: 'owner', source: 'Brief', text: 'Ship the fix.', replies: [] },
    { id: 2, from: 'alice', source: 'Alice', text: 'Status?', replies: [] },
    { id: 3, from: 'peer-a', text: 'Trial host note.', replies: [] },
    { id: 4, from: 'other', text: 'Hello.', replies: [] },
  ], config.cliPath, ['peer-a']).map(cause => cause.detail);

  // Render heartbeat wake prompt through the real daemon cycle entrypoint.
  const wakes: string[] = [];
  const state = emptyDaemonState(config);
  state.master.agentName = config.masterAgentName;
  state.master.pane = 'pane-1';
  state.master.startedAt = '2030-04-01T00:00:00.000Z';
  const now = Date.parse('2030-04-01T01:00:00.000Z');
  const effects: DaemonEffects = {
    snapshot: async () => ({ work: [workFixture({ key: 'GY-1', stage: 'ready', ready: true })], now: new Date(now).toISOString() }),
    agents: () => [{ name: config.masterAgentName, pane_id: 'pane-1', agent: 'claude', agent_status: 'idle' }],
    credentials: async () => ({}),
    closeSession: () => {},
    dispatch: async () => {},
    persist: async () => {},
    dispatchTick: async () => {},
    recordSession: async () => {},
    removeWorktree: async () => true,
    masterSession: {
      launch: async () => { throw new Error('unexpected launch'); },
      wake: async (_target, text) => { wakes.push(text); },
    },
  };
  await runCycle(config, state, effects, () => now);
  assert.equal(wakes.length, 1, 'daemon cycle emitted a heartbeat wake prompt');
  const heartbeatPrompt = wakes[0]!;

  // Every prompt names the install's stable launcher and never a cli-releases/SHA path.
  const allPrompts: [string, string][] = [
    ['launch', launchPrompt],
    ['handover', handoverPrompt],
    ['request', fullRequest],
    ['heartbeat wake', heartbeatPrompt],
    ...messagePrompts.map((detail, i): [string, string] => [`message wake #${i + 1}`, detail]),
  ];
  for (const [label, text] of allPrompts) {
    assert.doesNotMatch(text, /cli-releases\//, `${label} prompt must never name a cli-releases/SHA path`);
    const cliPaths = extractNodeCliPaths(text);
    assert.ok(cliPaths.length > 0, `${label} prompt names a node CLI command`);
    for (const cli of cliPaths) assert.equal(cli, stableLauncher, `${label} prompt names the install's stable launcher`);
  }

  // Claude harness rules match the stable launcher in the prompt.
  const plan = masterHarness(project, config, 'claude');
  assert.equal(harnessDecision(plan, `node ${stableLauncher} lead status`).decision, 'allow', 'master harness allows the stable launcher');

  // Deploy releases B and C, then reclaim removes release A (the copy the prompt was rendered from).
  await publishCliRelease(installDir, source, b);
  await publishCliRelease(installDir, source, c);
  const swept = await sweepCliReleases(installDir, run, join(root, 'no-proc'), join(root, 'no-units'));
  assert.ok(swept.removed.includes(releaseA), `reclaim removed old release A (${releaseA}); removed=${JSON.stringify(swept.removed)} left=${JSON.stringify(swept.left)}`);
  assert.equal(existsSync(releaseA), false, 'old release copy A is gone from disk');

  // The command named in the running Lead's launch prompt still runs and reports the served release C.
  const namedInLaunch = extractNodeCliPaths(launchPrompt)[0]!;
  const out = execFileSync(process.execPath, [namedInLaunch, 'lead', 'status'], { encoding: 'utf8', cwd: project, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(out.trim(), `SERVED ${c} lead status`, 'command from Lead launch prompt runs and reports the served release');
});
