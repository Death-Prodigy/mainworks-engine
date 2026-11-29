// GY-4215: the daily scratch onboarding run lets one real Builder account implement a one-line item,
// and lead status shows the minutes from install start to that merge, or the first step that failed
// and its sentence, beside the stand-in result.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { bootstrapGate, gateRecordPath, runDiagnostics, writeGateRecord } from '../src/batch-gate.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import type { HeadlessExec } from '../src/headless-session.js';
import type { MasterConfig } from '../src/master/profiles.js';
import { realBuilder } from '../src/onboarding-builder.js';
import { measureOnboarding } from '../src/onboarding-scratch.js';
import { runOnboardingTime } from '../src/onboarding-time.js';
import { gitRepo } from './helpers/git-repo.js';
import { withDatabase } from './helpers/postgres.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const commit = 'a'.repeat(40);
type Shown = { minutes: number; result: string; realBuilder: { minutes: number; result: string; failedStep: string | null } | null };

/** One daily run on fresh scratch installs — the stand-in, then one real Builder whose run is `exec` — read back through lead status. */
async function leadStatusAfter(exec: HeadlessExec) {
  const scratch = await temporaryDirectory('onboarding-real-builder');
  const home = join(scratch, 'builder-home'), seen: { env: Record<string, string>; cwd: string }[] = [];
  await mkdir(home);
  const config = { url: 'http://127.0.0.1:5', repository: 'fixture/onboarding', credentialFile: join(scratch, 'coordinator.token'), cliPath: '/bin/true', hostId: 'test-host', baseBranch: 'main', workers: [], run: { intervalSeconds: 30 } } as unknown as MasterConfig;
  const builder = realBuilder(scratch, config, {
    select: async () => ({ account: { name: 'builder-1', kind: 'claude', home }, health: null, skipped: [], release: async () => true }),
    headless: async (command, args, options) => { seen.push({ env: options.env, cwd: options.cwd }); return exec(command, args, options); },
  });
  const run = async (name: string, withBuilder: boolean) => {
    const store = await withDatabase(name);
    await store.init();
    try { return { run: await measureOnboarding(store, { scratch: join(scratch, name), commit, ...(withBuilder ? { builder } : {}) }), work: await store.list() }; } finally { await store.close(); }
  };
  const standIn = await run('onboarding_stand_in', false), real = await run('onboarding_real_builder', true);
  const record = bootstrapGate('fixture/onboarding', commit);
  await runDiagnostics({ now: Date.now, file: async () => ({ item: null }), diagnose: async () => ({ failed: [], catalogMs: 1, onboarding: { ...standIn.run, realBuilder: real.run } }) }, record);
  const root = join(scratch, 'root');
  await mkdir(root);
  await writeGateRecord(gateRecordPath(root), record);
  const report = await masterStatusReport(root, config, async () => ({ work: [], now: new Date().toISOString() }), (command, args) => command === 'git' ? execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) : '') as unknown as { batchGate: { onboarding: Shown } };
  return { shown: report.batchGate.onboarding, real, home, seen, origin: join(scratch, 'onboarding_real_builder', 'origin.git') };
}

test('e2e:scratch-onboarding-real-builder — one real Builder account implements the one-line item and lead status shows its install-to-merge minutes beside the stand-in', async () => {
  const requests: string[] = [];
  const { shown, real, home, seen, origin } = await leadStatusAfter(async (_command, args, options) => {
    requests.push(args.at(-1)!);
    await writeFile(join(options.cwd, 'footer.txt'), 'v1.0.0\n');
    return '{"type":"result","result":"Done"}';
  });
  assert.equal(requests.length, 1, 'the Builder ran once');
  assert.match(requests[0]!, /Show the version number in the footer/);
  assert.equal(seen[0]!.env.CLAUDE_CONFIG_DIR, home, 'the run is on the chosen account\'s own login');
  assert.equal(real.run.result, 'passed', JSON.stringify(real.run));
  assert.equal(real.work[0]!.stage, 'done');
  const pushed = execFileSync('git', ['--git-dir', origin, 'show', 'main:footer.txt'], { encoding: 'utf8' });
  assert.equal(pushed, 'v1.0.0\n', 'the Builder\'s own change reached the scratch remote');
  assert.equal(shown.result, 'passed', 'the stand-in result stays');
  assert.ok(shown.realBuilder!.minutes > 0, JSON.stringify(shown));
  assert.deepEqual({ result: shown.realBuilder!.result, failedStep: shown.realBuilder!.failedStep }, { result: 'passed', failedStep: null });
});

test('e2e:scratch-onboarding-real-builder — a Builder that changes nothing shows the first failed step and its sentence in lead status', async () => {
  const { shown } = await leadStatusAfter(async () => '{"type":"result","result":"Nothing to do"}');
  assert.equal(shown.result, 'passed', 'the stand-in result stays');
  assert.equal(shown.realBuilder!.result, 'failed');
  assert.equal(shown.realBuilder!.failedStep, 'the Builder submits: The Builder changed no file');
});

test('e2e:scratch-onboarding-real-builder — the daily run runs the scratch install twice, the second with the install\'s real Builder, and keeps both', async () => {
  const { root, git } = await gitRepo({ label: 'onboarding-real-builder-repo', files: { 'README.md': '# fixture\n' }, message: 'fixture' });
  await mkdir(join(root, 'scripts'));
  await writeFile(join(root, 'scripts', 'onboarding-time.ts'), `const real = process.argv[3] === '--real-builder';\nconsole.log(JSON.stringify({ at: '2026-11-29T00:00:00.000Z', commit: process.argv[2], minutes: real ? 7.5 : 0.1, result: 'passed', handFixes: [], ...(real ? { builderRoot: process.argv[4] } : {}) }));\n`);
  git('add', '.'); git('commit', '-q', '-m', 'scripted');
  const sha = git('rev-parse', 'HEAD');
  const run = await runOnboardingTime({ root, commit: sha, builderRoot: '/install/root' });
  assert.equal(run.minutes, 0.1);
  assert.deepEqual(run.realBuilder, { at: '2026-11-29T00:00:00.000Z', commit: sha, minutes: 7.5, result: 'passed', handFixes: [], builderRoot: '/install/root' });
});
