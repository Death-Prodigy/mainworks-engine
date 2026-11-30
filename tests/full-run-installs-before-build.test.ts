// Bound proof for GY-4370 AC-1, AC-2:
// - The scheduled full run installs the project's dependencies with its declared package manager
//   (installArgv from src/package-manager.ts) before building, so a pnpm/turbo project's build
//   finds root devDependency binaries such as turbo.
// - A failed install is reported as the failing step with its last output lines, collapsed into
//   one filed item when it stops multiple cases, and never contains a literal 'undefined'.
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
import { installArgv, packageManager } from '../src/package-manager.js';
import { runTrialAttempt } from '../src/merge-writer/trial.js';
import type { TrialE2eCase } from '../src/merge-writer/e2e-trial.js';
import type { Work } from '../src/model.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { writePnpmWorkspace } from './helpers/pnpm-workspace-fixture.js';
import { workFixture } from './helpers/work-fixture.js';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const shardScript = join(repoRoot, 'scripts', 'e2e-shard.mjs');
const tsxLoader = join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs');

const asWork = (item: FaultItem, key: string): Work => workFixture({
  id: `work-${key}`, key, title: item.title, description: item.description, type: item.type, priority: item.priority,
  faultKey: item.faultKey, criteria: item.criteria, stage: 'backlog', ready: false, revision: 1, epoch: 0,
  createdAt: '2026-11-30T12:00:00.000Z', updatedAt: '2026-11-30T12:00:00.000Z', stageEnteredAt: '2026-11-30T12:00:00.000Z',
} as never) as Work;

const freePort = () => new Promise<number>((resolvePort, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const port = (server.address() as { port: number }).port;
    server.close(() => resolvePort(port));
  });
});

async function createPnpmTurboRepo(dir: string, servePort: number) {
  writePnpmWorkspace(dir, {
    'package.json': JSON.stringify({
      name: 'huck-standin',
      private: true,
      packageManager: 'pnpm@10.33.2',
      scripts: { build: 'turbo run build', test: 'node -e 0' },
      devDependencies: { turbo: '^2.3.4' },
    }, null, 2),
    'turbo.json': JSON.stringify({ tasks: { build: { dependsOn: ['^build'] } } }),
    'graphyard.json': JSON.stringify({
      delivery: { mode: 'local', mergeGate: { preMerge: [{ check: 'test', command: 'node -e 0', source: 'script', reason: 'fixture' }], perCandidate: [] } },
      e2e: { serve: { command: 'node serve.mjs', url: `http://127.0.0.1:${servePort}/healthz`, readySeconds: 10 } },
    }, null, 2),
    'serve.mjs': `import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
if (!existsSync('dist/built.marker')) { console.error('missing dist/built.marker'); process.exit(1); }
createServer((_req, res) => { res.writeHead(200); res.end('ok'); }).listen(${servePort}, '127.0.0.1');
`,
    'e2e/cases/case-one.json': JSON.stringify({
      id: 'case-one', title: 'Case one', target: 'any', required: false,
      steps: [{ kind: 'command', name: 'pass', run: 'exit 0', timeoutSeconds: 10 }],
    }),
    'e2e/cases/case-two.json': JSON.stringify({
      id: 'case-two', title: 'Case two', target: 'any', required: false,
      steps: [{ kind: 'command', name: 'pass', run: 'exit 0', timeoutSeconds: 10 }],
    }),
  });
  const { git } = await gitRepo({ root: dir });
  git('add', '.');
  git('commit', '-q', '-m', 'init pnpm turbo stand-in');
  return git('rev-parse', 'HEAD');
}

function writeFakeNpm(binDir: string, logFile: string) {
  mkdirSync(binDir, { recursive: true });
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const mode = process.env.FAKE_NPM_MODE || 'ok';

if (args.includes('install')) {
  if (mode === 'install-fail') {
    console.log('undefined');
    console.error('ERR_PNPM_OUTDATED_LOCKFILE Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date');
    process.exit(1);
  }
  const binPath = path.join(process.cwd(), 'node_modules', '.bin');
  fs.mkdirSync(binPath, { recursive: true });
  const turboPath = path.join(binPath, 'turbo');
  fs.writeFileSync(turboPath, '#!/usr/bin/env node\\nconst fs = require("node:fs"); fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/built.marker", "ok");\\n');
  fs.chmodSync(turboPath, 0o755);
  process.exit(0);
}

if (args.includes('exec') && args.includes('turbo')) {
  const turboPath = path.join(process.cwd(), 'node_modules', '.bin', 'turbo');
  if (!fs.existsSync(turboPath)) {
    console.log('undefined');
    console.error('ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL Command "turbo" not found');
    process.exit(254);
  }
  execFileSync(turboPath, ['run', 'build'], { stdio: 'inherit' });
  process.exit(0);
}

process.exit(0);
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
  writeFileSync(list, 'e2e/cases/case-one.json\ne2e/cases/case-two.json\n');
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

test('integration:full-run-installs-before-build — scheduled full run installs pnpm dependencies before building and files a failed install with output and no undefined', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('full-run-installs-before-build');
  const binDir = join(root, 'bin');
  const npmLog = join(root, 'npm-calls.jsonl');
  writeFakeNpm(binDir, npmLog);

  // 1. Stand-in pnpm project whose build needs root devDependency binary `turbo`.
  const repoDir = join(root, 'pnpm-repo');
  const head = await createPnpmTurboRepo(repoDir, await freePort());
  const expectedInstall = installArgv(packageManager(repoDir));

  const passed = runShard(repoDir, binDir);
  assert.equal(passed.status, 0, `full-run shard must install before building so turbo is found: ${JSON.stringify(passed.entries)}`);
  assert.equal(passed.entries.length, 2);
  assert.ok(passed.entries.every(entry => entry.executed === 1 && entry.failed === 0), `both cases must pass: ${JSON.stringify(passed.entries)}`);

  const calls = readFileSync(npmLog, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.ok(calls.length >= 2, `expected install then build calls, got: ${JSON.stringify(calls)}`);
  assert.deepEqual(['npm', ...calls[0]!], expectedInstall, `first call must be installArgv(manager): ${JSON.stringify(calls[0])}`);
  assert.ok(calls[1]!.includes('turbo') && calls[1]!.includes('build'), `second call must be turbo build: ${JSON.stringify(calls[1])}`);

  // 2. Stand-in whose install fails -> reports install step with output, collapses into one filed item, and never contains 'undefined'.
  const failLog = join(root, 'npm-fail-calls.jsonl');
  const failBin = join(root, 'fail-bin');
  writeFakeNpm(failBin, failLog);

  const failedShard = runShard(repoDir, failBin, { FAKE_NPM_MODE: 'install-fail' });
  assert.equal(failedShard.status, 1, 'failed install must fail the shard');
  assert.equal(failedShard.entries.length, 2);

  const failCalls = readFileSync(failLog, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.equal(failCalls.length, 1, `build must not run after failed install: ${JSON.stringify(failCalls)}`);
  assert.deepEqual(['npm', ...failCalls[0]!], expectedInstall);

  for (const entry of failedShard.entries) {
    assert.ok(entry.failingStep, `failingStep must be set for ${entry.proof}`);
    assert.match(entry.failingStep!, /^the install step npm exec --yes -- pnpm@10\.33\.2 install --frozen-lockfile failed:/, `failingStep names install step: ${entry.failingStep}`);
    assert.match(entry.failingStep!, /ERR_PNPM_OUTDATED_LOCKFILE/, `failingStep carries install output: ${entry.failingStep}`);
    assert.match(entry.failingStep!, /\(exit 1\)/, `failingStep carries exit code: ${entry.failingStep}`);
    assert.doesNotMatch(entry.failingStep!, /\bundefined\b/, `failingStep must never contain undefined: ${entry.failingStep}`);
    assert.ok(entry.output?.some(line => line.includes('ERR_PNPM_OUTDATED_LOCKFILE')), `entry.output carries install error: ${JSON.stringify(entry.output)}`);
    assert.ok(!entry.output?.some(line => /\bundefined\b/.test(line)), `entry.output must not contain standalone undefined: ${JSON.stringify(entry.output)}`);
  }

  // Feed shard failures through runDiagnostics -> gateFiledItem to verify the filed item.
  const record = bootstrapGate('hello-huck/huck', head);
  const now = Date.parse('2026-11-30T12:05:00.000Z');
  const created: { item: FaultItem; idempotencyKey: string }[] = [];
  const work: Work[] = [];
  const file: GatePorts['file'] = async ({ refile, ...input }) => {
    const result = await fileLoopFault(
      {
        work, now,
        createWork: async (item, idempotencyKey) => {
          const key = `GY-${600 + created.length}`;
          created.push({ item, idempotencyKey });
          work.push(asWork(item, key));
          return { key };
        },
      },
      gateFiledItem(input, 'main', 'hello-huck/huck'),
      input.description,
      refile ? `${input.key}:${refile}` : input.key,
      !!refile,
    );
    return { item: result.action === 'unwired' ? null : result.item };
  };

  const failedProofs = failedShard.entries.map(entry => entry.proof);
  const failed = await runDiagnostics({
    now: () => now,
    file,
    faultDedup: () => true,
    open: () => true,
    diagnose: async () => ({
      failed: failedProofs,
      catalogMs: 1_000,
      details: Object.fromEntries(failedShard.entries.map(entry => [entry.proof, entry.failingStep!])),
      outputs: Object.fromEntries(failedShard.entries.filter(entry => entry.output?.length).map(entry => [entry.proof, entry.output!])),
    }),
  }, record);

  assert.deepEqual(failed, ['e2e:case-one', 'e2e:case-two']);
  assert.equal(created.length, 1, `shared install failure across two cases must file ONE item, got ${created.length}`);
  const filed = created[0]!.item;
  assert.match(filed.title, /install step.*pnpm@10\.33\.2 install --frozen-lockfile/, `title names install step: ${filed.title}`);
  assert.match(filed.description, /ERR_PNPM_OUTDATED_LOCKFILE/, `description carries install output: ${filed.description}`);
  assert.doesNotMatch(filed.title, /\bundefined\b/, `filed title must not contain undefined: ${filed.title}`);
  assert.doesNotMatch(filed.description, /\bundefined\b/, `filed description must not contain undefined: ${filed.description}`);
  assert.doesNotMatch(filed.reason, /\bundefined\b/, `filed reason must not contain undefined: ${filed.reason}`);
  assert.deepEqual(gateSummary(record)!.diagnosticFailures.map(f => f.item), ['GY-600', 'GY-600']);

  // 3. Full-suite trial path (runTrialAttempt) also reports a failed install with its output and no 'undefined'.
  const trialBase = await temporaryDirectory('full-run-install-fail-trial', root);
  const trialRun: ChildRun = async (command, args, options) => {
    if (command === 'npm' && args.includes('install')) {
      throw Object.assign(new Error('Command failed'), {
        status: 1,
        stdout: 'undefined\n',
        stderr: 'ERR_PNPM_OUTDATED_LOCKFILE lockfile mismatch\n',
      });
    }
    return execFileSync(command, args, { cwd: options?.cwd, env: options?.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };
  const trialVerdict = await runTrialAttempt({
    root: repoDir, base: trialBase, mergeSha: head, baseTip: head,
    changedFiles: ['package.json'], timeoutMs: 60_000, caches: true, run: trialRun,
    environment: { PATH: process.env.PATH! },
  });
  assert.equal(trialVerdict.build, 'fail');
  assert.ok(trialVerdict.failingCase, 'failed trial install must populate failingCase');
  assert.match(trialVerdict.failingCase!, /^the install step .*install --frozen-lockfile failed:/, `trial failingCase names install step: ${trialVerdict.failingCase}`);
  assert.match(trialVerdict.failingCase!, /ERR_PNPM_OUTDATED_LOCKFILE/, `trial failingCase carries install output: ${trialVerdict.failingCase}`);
  assert.doesNotMatch(trialVerdict.failingCase!, /\bundefined\b/, `trial failingCase must not contain undefined: ${trialVerdict.failingCase}`);
});
