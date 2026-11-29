// Bound proof for GY-4247 AC-1, AC-2, AC-3:
// - The full run's build step runs the build command graphyard.json declares when one is declared
//   (falling back to today's build otherwise).
// - A failing build step's reason carries its last output lines and its exit code or signal, never
//   an empty reason.
// - When several full-run cases fail at the same shared build step, the loop files one item naming
//   the step and every case it stopped, not one item per case.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootstrapGate, gateSummary, runDiagnostics, type GatePorts } from '../src/batch-gate.js';
import { fileLoopFault, gateFiledItem, type FaultItem } from '../src/daemon/control-plane.js';
import type { ChildRun } from '../src/child-runner.js';
import { runTrialAttempt } from '../src/merge-writer/trial.js';
import type { TrialE2eCase } from '../src/merge-writer/e2e-trial.js';
import type { Work } from '../src/model.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { writePnpmWorkspace } from './helpers/pnpm-workspace-fixture.js';
import { workFixture } from './helpers/work-fixture.js';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const shardScript = join(repoRoot, 'scripts', 'e2e-shard.mjs');
const tsxLoader = join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs');

const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const asWork = (item: FaultItem, key: string): Work => workFixture({
  id: `work-${key}`, key, title: item.title, description: item.description, type: item.type, priority: item.priority,
  faultKey: item.faultKey, criteria: item.criteria, stage: 'backlog', ready: false, revision: 1, epoch: 0,
  createdAt: '2026-11-29T12:00:00.000Z', updatedAt: '2026-11-29T12:00:00.000Z', stageEnteredAt: '2026-11-29T12:00:00.000Z',
} as never) as Work;

const freePort = () => new Promise<number>((resolvePort, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const port = (server.address() as { port: number }).port;
    server.close(() => resolvePort(port));
  });
});

function createPnpmTurboRepo(dir: string, options: { declareBuild?: boolean; servePort: number }) {
  const preMerge = [
    ...(options.declareBuild ? [{ check: 'build', command: 'pnpm exec turbo run build --filter=one', source: 'script', reason: 'Build only package one' }] : []),
    { check: 'test', command: 'node -e 0', source: 'script', reason: 'fixture' },
  ];
  const port = options.servePort;
  writePnpmWorkspace(dir, {
    'package.json': JSON.stringify({
      name: 'workspace',
      private: true,
      packageManager: 'pnpm@10.33.2',
      scripts: { build: 'turbo run build', test: 'node -e 0' },
      devDependencies: { turbo: '^2' },
    }, null, 2),
    'turbo.json': JSON.stringify({ tasks: { build: { dependsOn: ['^build'] } } }),
    'graphyard.json': JSON.stringify({
      delivery: { mode: 'local', mergeGate: { preMerge, perCandidate: [] } },
      e2e: { serve: { command: `node serve.mjs`, url: `http://127.0.0.1:${port}/healthz`, readySeconds: 10 } },
    }, null, 2),
    'serve.mjs': `import { createServer } from 'node:http';
createServer((_req, res) => { res.writeHead(200); res.end('ok'); }).listen(${port}, '127.0.0.1');
`,
    'e2e/cases/pm-one.json': JSON.stringify({
      id: 'pm-one', title: 'PM one', target: 'any', required: false,
      steps: [{ kind: 'command', name: 'pass', run: 'exit 0', timeoutSeconds: 10 }],
    }),
    'e2e/cases/pm-two.json': JSON.stringify({
      id: 'pm-two', title: 'PM two', target: 'any', required: false,
      steps: [{ kind: 'command', name: 'pass', run: 'exit 0', timeoutSeconds: 10 }],
    }),
  });
  gitIn(dir, 'init', '-q', '-b', 'main');
  gitIn(dir, 'config', 'user.email', 'test@example.com');
  gitIn(dir, 'config', 'user.name', 'Test');
  gitIn(dir, 'add', '.');
  gitIn(dir, 'commit', '-q', '-m', 'init pnpm turbo workspace');
  return gitIn(dir, 'rev-parse', 'HEAD');
}

function writeFakeNpm(binDir: string, logFile: string) {
  mkdirSync(binDir, { recursive: true });
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const mode = process.env.FAKE_NPM_MODE || 'silent-root-fail';
if (args.includes('install')) process.exit(0);
if (args.includes('--filter=one')) {
  if (mode === 'filtered-fail-output') {
    console.log('building @ws/one...');
    console.error('error TS2304: Cannot find name missingSymbol');
    process.exit(2);
  }
  if (mode === 'filtered-fail-signal') {
    console.error('last line before oom');
    process.kill(process.pid, 'SIGKILL');
  }
  process.exit(0);
}
// Unfiltered root build: fails silently (no stdout, no stderr).
process.exit(1);
`;
  const npmPath = join(binDir, 'npm');
  writeFileSync(npmPath, script);
  chmodSync(npmPath, 0o755);
}

function runShard(repoDir: string, binDir: string, extraEnv: Record<string, string> = {}): { status: number; entries: TrialE2eCase[] } {
  const scratch = join(repoDir, '.shard-io');
  mkdirSync(scratch, { recursive: true });
  const list = join(scratch, 'list.txt');
  const records = join(scratch, 'records.jsonl');
  writeFileSync(list, 'e2e/cases/pm-one.json\ne2e/cases/pm-two.json\n');
  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}`, ...extraEnv };
  let status = 0;
  try {
    execFileSync(process.execPath, ['--import', tsxLoader, shardScript, list, records, '30000'], {
      cwd: repoDir, env, stdio: 'pipe',
    });
  } catch (error: any) {
    status = typeof error?.status === 'number' ? error.status : 1;
  }
  const raw = readFileSync(records, 'utf8').trim();
  const entries = raw ? raw.split('\n').map(line => JSON.parse(line) as TrialE2eCase) : [];
  return { status, entries };
}

test('integration:full-run-declared-build-and-reason — pnpm turbo workspace runs declared filtered build, keeps non-empty failure reason, and files one item for two cases stopped by the same build', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('full-run-declared-build');
  const binDir = join(root, 'bin');
  const npmLog = join(root, 'npm-calls.jsonl');
  writeFakeNpm(binDir, npmLog);

  // 1. Declared filtered build in graphyard.json runs in both trial (full run) and e2e-shard,
  //    avoiding the stand-in root build that fails silently.
  const declaredRepo = join(root, 'declared-repo');
  const declaredHead = createPnpmTurboRepo(declaredRepo, { declareBuild: true, servePort: await freePort() });

  const trialBuildCalls: string[][] = [];
  const trialRun: ChildRun = async (command, args, options) => {
    if (command === 'npm' && args.includes('install')) return '';
    if (command === 'npm' && args.includes('build')) {
      trialBuildCalls.push([command, ...args]);
      if (!args.includes('--filter=one')) {
        throw Object.assign(new Error('Command failed'), { status: 1, stdout: '', stderr: '' });
      }
      return '';
    }
    return execFileSync(command, args, { cwd: options?.cwd, env: options?.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };
  const trialBase = await temporaryDirectory('full-run-declared-trial', root);
  const trialVerdict = await runTrialAttempt({
    root: declaredRepo, base: trialBase, mergeSha: declaredHead, baseTip: declaredHead,
    changedFiles: ['package.json'], timeoutMs: 60_000, caches: true, run: trialRun,
    environment: { PATH: process.env.PATH! },
  });
  assert.equal(trialVerdict.build, 'pass', 'full-run trial must run graphyard.json declared filtered build and pass');
  assert.equal(trialBuildCalls.length, 1, 'exactly one build invocation in full-run trial');
  assert.ok(trialBuildCalls[0]!.includes('--filter=one'), `trial build must use declared --filter=one: ${JSON.stringify(trialBuildCalls[0])}`);

  const shardDeclared = runShard(declaredRepo, binDir);
  assert.equal(shardDeclared.status, 0, `e2e-shard must pass when declared filtered build runs: ${JSON.stringify(shardDeclared.entries)}`);
  assert.equal(shardDeclared.entries.length, 2);
  assert.ok(shardDeclared.entries.every(entry => entry.executed === 1 && entry.failed === 0), `both cases pass: ${JSON.stringify(shardDeclared.entries)}`);

  // 2. Failing build keeps a non-empty reason with exit code/signal and last output lines (never empty).
  // 2a. Fallback (no declared build) hits the silent root build -> non-empty reason naming exit 1.
  const fallbackRepo = join(root, 'fallback-repo');
  const fallbackHead = createPnpmTurboRepo(fallbackRepo, { declareBuild: false, servePort: await freePort() });
  const fallbackTrialBase = await temporaryDirectory('full-run-fallback-trial', root);
  const fallbackTrialVerdict = await runTrialAttempt({
    root: fallbackRepo, base: fallbackTrialBase, mergeSha: fallbackHead, baseTip: fallbackHead,
    changedFiles: ['package.json'], timeoutMs: 60_000, caches: true, run: trialRun,
    environment: { PATH: process.env.PATH! },
  });
  assert.equal(fallbackTrialVerdict.build, 'fail', 'fallback without declared build hits the silent root build');
  assert.ok(fallbackTrialVerdict.failingCase, 'failing trial build carries a non-empty reason');
  assert.match(fallbackTrialVerdict.failingCase!, /exit 1/, `failing trial build reason names exit code: ${fallbackTrialVerdict.failingCase}`);

  const shardSilent = runShard(fallbackRepo, binDir);
  assert.equal(shardSilent.status, 1, 'fallback silent root build fails the shard');
  assert.equal(shardSilent.entries.length, 2);
  for (const entry of shardSilent.entries) {
    assert.ok(entry.failingStep, `failingStep must be present for ${entry.proof}`);
    assert.doesNotMatch(entry.failingStep!, /failed:\s*$/, `failingStep must never end with an empty reason: ${entry.failingStep}`);
    assert.match(entry.failingStep!, /exit 1/, `silent failure must name exit code: ${entry.failingStep}`);
  }

  // 2b. Declared build failing with output lines -> reason includes last output lines AND exit code.
  const shardOutput = runShard(declaredRepo, binDir, { FAKE_NPM_MODE: 'filtered-fail-output' });
  assert.equal(shardOutput.status, 1);
  assert.equal(shardOutput.entries.length, 2);
  for (const entry of shardOutput.entries) {
    assert.match(entry.failingStep!, /exit 2/, `reason carries exit code: ${entry.failingStep}`);
    assert.match(entry.failingStep!, /TS2304: Cannot find name missingSymbol/, `reason carries last output line: ${entry.failingStep}`);
  }

  // 2c. Declared build killed by signal -> reason includes signal AND last output line.
  const shardSignal = runShard(declaredRepo, binDir, { FAKE_NPM_MODE: 'filtered-fail-signal' });
  assert.equal(shardSignal.status, 1);
  for (const entry of shardSignal.entries) {
    assert.match(entry.failingStep!, /signal SIGKILL/, `reason carries exit signal: ${entry.failingStep}`);
    assert.match(entry.failingStep!, /last line before oom/, `reason carries last output line before signal: ${entry.failingStep}`);
  }

  // 3. Two cases stopped by the same shared build step file ONE item naming the step and both cases.
  const record = bootstrapGate('owner/huck', declaredHead);
  const now = Date.parse('2026-11-29T12:05:00.000Z');
  const created: { item: FaultItem; idempotencyKey: string }[] = [];
  const work: Work[] = [];
  const file: GatePorts['file'] = async ({ refile, ...input }) => {
    const result = await fileLoopFault(
      {
        work, now,
        createWork: async (item, idempotencyKey) => {
          const key = `GY-${500 + created.length}`;
          created.push({ item, idempotencyKey });
          work.push(asWork(item, key));
          return { key };
        },
      },
      gateFiledItem(input, 'main', 'owner/huck'),
      input.description,
      refile ? `${input.key}:${refile}` : input.key,
      !!refile,
    );
    return { item: result.action === 'unwired' ? null : result.item };
  };

  const failedProofs = shardOutput.entries.map(entry => entry.proof);
  const failed = await runDiagnostics({
    now: () => now,
    file,
    faultDedup: () => true,
    open: () => true,
    diagnose: async () => ({
      failed: failedProofs,
      catalogMs: 2_000,
      details: Object.fromEntries(shardOutput.entries.map(entry => [entry.proof, entry.failingStep!])),
      outputs: Object.fromEntries(shardOutput.entries.filter(entry => entry.output?.length).map(entry => [entry.proof, entry.output!])),
    }),
  }, record);

  assert.deepEqual(failed, ['e2e:pm-one', 'e2e:pm-two']);
  assert.equal(created.length, 1, `two cases stopped by one shared build step must file ONE item, got ${created.length}: ${JSON.stringify(created.map(c => c.item.title))}`);
  const filed = created[0]!.item;
  assert.match(filed.title, /build/i, `filed title names the build step: ${filed.title}`);
  assert.ok(filed.description.includes('--filter=one'), `filed description names the build step command: ${filed.description}`);
  assert.ok(filed.description.includes('e2e:pm-one'), `filed description names e2e:pm-one: ${filed.description}`);
  assert.ok(filed.description.includes('e2e:pm-two'), `filed description names e2e:pm-two: ${filed.description}`);
  assert.match(filed.description, /TS2304: Cannot find name missingSymbol/, `filed description carries the build failure output: ${filed.description}`);
  const summary = gateSummary(record)!;
  assert.deepEqual(summary.diagnosticFailures.map(f => f.item), ['GY-500', 'GY-500'], 'gateSummary maps every stopped case to the one filed item');
});
