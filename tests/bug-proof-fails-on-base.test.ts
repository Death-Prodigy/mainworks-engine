import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trialHarness } from '../src/merge-writer/trial-container.js';
import { tmpdir } from 'node:os';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { mergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { mergeOne, type MergeRecordEvent } from '../src/merge-writer/executor.js';
import { masterGuide } from '../src/master/guide.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { mergePortsFixture } from './helpers/merge-writer-cycle.js';
import { proofPassesOnBasePrefix } from '../src/model/rework-ground.js';
import type { Work } from '../src/model.js';
import { runTrial } from '../src/merge-writer/trial.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';

// GY-2984, GY-3167: a feature or bug item's proofs run on the base tip in the merge writer's trial; one whose
// proofs all already pass there is refused as not reproduced. Chores are exempt.

const identity = { GIT_AUTHOR_NAME: 'Someone', GIT_AUTHOR_EMAIL: 'someone@example.com', GIT_COMMITTER_NAME: 'Someone', GIT_COMMITTER_EMAIL: 'someone@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const own = 'unit:tests/bug-proof-fails-on-base.test.ts';
const proof = 'unit:bug-proof-fails-on-base', e2eProof = 'e2e:home-shows-fix';
const servePort = 20000 + ((process.pid + 7) % 20_000);
const homeCase = { id: 'home-shows-fix', title: 'The home page shows the fix', target: 'any', required: false,
  steps: [{ kind: 'http', method: 'GET', path: '/', status: 200, expect: [{ path: 'message', equals: 'fixed' }] }] };
const config = loopConfig({ cliPath: '/bin/graphyard', run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });
const policy = { mode: 'local', mergeGate: { preMerge: [{ check: 'test', command: 'npm run test', source: 'script', reason: 'fixture' }], perCandidate: [] }, candidateSchedule: null, deploy: { adapter: 'command', project: null, uat: null, production: null } };

/** A repository whose test check prints the proof's case, when its file exists, passing exactly when src/fixed exists; `fixedOnBase` puts the fix on the base, else the head adds it; `newProof` adds the proof file only on the head. */
async function repository(fixedOnBase: boolean, e2e = false, newProof = false) {
  const root = await temporaryDirectory('bug-proof-repo', tmpdir());
  const write = (path: string, content: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
  write('package.json', JSON.stringify({ name: 'fixture', scripts: { build: 'true', test: 'node test.js' } }));
  write('graphyard.json', JSON.stringify({ delivery: policy, ...(e2e ? { e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'node serve.js', url: `http://127.0.0.1:${servePort}`, readySeconds: 10 } } } : {}) }));
  if (e2e) {
    write('serve.js', `require('node:http').createServer((q, r) => { r.writeHead(200, {'Content-Type':'application/json'}); r.end(JSON.stringify({ message: 'fixed' })); }).listen(${servePort}, '127.0.0.1');\n`);
    write('e2e/cases/home-shows-fix.json', JSON.stringify(homeCase));
  }
  // Like a real runner, the proof's case runs only where its test file exists.
  write('test.js', `const { existsSync } = require('node:fs');\nif (!existsSync('tests/fix.test.ts')) process.exit(0);\nconst ok = existsSync('src/fixed');\nconsole.log((ok ? 'ok' : 'not ok') + ' 1 - ${proof} the fix holds');\nprocess.exit(ok ? 0 : 1);\n`);
  if (!newProof) write('tests/fix.test.ts', `// ${proof}\n`);
  if (fixedOnBase) write('src/fixed', '');
  const { head: base } = await gitRepo({ root, files: {} });
  git(root, 'checkout', '-q', '--detach');
  write(fixedOnBase ? 'src/other' : 'src/fixed', '');
  if (newProof) write('tests/fix.test.ts', `// ${proof}\n`);
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'head');
  const head = git(root, 'rev-parse', 'HEAD');
  git(root, 'checkout', '-q', 'main');
  return { root, base, head };
}

// These trusted fixtures run real checks and E2E steps locally; container isolation is covered separately.
// npm's install and build are stood in for.
const run: ChildRun = async (command, args, options) => {
  options = { ...options, wrapper: undefined };
  if (command === 'node' && args.at(-1)?.endsWith('/run.mjs')) {
    const script = args.at(-1)!;
    const harness = fileURLToPath(new URL('..', import.meta.url));
    writeFileSync(script, readFileSync(script, 'utf8').replaceAll(trialHarness, harness));
    return defaultChildRun(command, ['--import', 'tsx', script], { ...options, cwd: harness });
  }
  if (command === 'git') return defaultChildRun(command, args, { ...options, env: { ...process.env, ...identity, ...options?.env } });
  if (command !== 'npm') return defaultChildRun(command, args, options);
  if (args[0] === 'run' && args[1] === 'test') {
    try { return await defaultChildRun('node', ['test.js'], options); }
    catch (error) { throw Object.assign(new Error('Command failed: npm run test'), { status: 1, signal: null, stdout: (error as { stdout?: string }).stdout ?? '', stderr: '' }); }
  }
  return '';
};

async function merge(repo: Awaited<ReturnType<typeof repository>>, type: Work['type'], proofs = [proof]) {
  const events: MergeRecordEvent[] = [];
  const reads = mergeWriterReads(config, repo.root, run, { base: await temporaryDirectory('bug-proof-trials', tmpdir()), record: async () => {},  environment: { PATH: process.env.PATH! } });
  const ports = mergePortsFixture({ now: () => Date.parse('2030-01-01T00:00:00Z'), fetch: async () => repo.base, merge: reads.merge, trial: reads.trial, record: async (_work, event) => { events.push(event); } });
  const work = workFixture({ id: 'w-2984', key: 'GY-2984', type, title: 'fix', candidate: { sha: repo.head, baseSha: repo.base, pr: 1, branch: 'graphyard/gy-2984-1', author: 'worker' }, submission: { epoch: 1, pr: 1 }, criteria: [{ id: 'AC-1', text: 'the bug is fixed', proofs }] });
  return { outcome: await mergeOne(ports, work), events };
}

test(`${own} — a bug or feature item whose proof passes on the base tip is refused as not reproduced naming the proof and the tip; a chore merges; one whose proof fails on the base and passes on the head merges`, { timeout: 300_000 }, async () => {
  const fixed = await repository(true);
  for (const type of ['bug', 'feature'] as const) {
    const refused = await merge(fixed, type);
    assert.equal(refused.outcome.outcome, 'refused', `${type}: ${JSON.stringify(refused.outcome)}`);
    assert.equal((refused.outcome as { reason: string }).reason, `${proofPassesOnBasePrefix}: ${proof} already passes on the base tip ${fixed.base} without this change, so it shows nothing the change does. Change tests/fix.test.ts so a case fails on the base tip and passes with the change.`);
    assert.ok(refused.events.some(event => event.kind === 'refused'), 'the refusal is recorded, grounding the rework');
  }

  const chore = await merge(fixed, 'chore');
  assert.equal(chore.outcome.outcome, 'merged', JSON.stringify(chore.outcome));

  const broken = await repository(false);
  for (const type of ['bug', 'feature'] as const) {
    const fix = await merge(broken, type);
    assert.equal(fix.outcome.outcome, 'merged', `${type}: ${JSON.stringify(fix.outcome)}`);
    const trial = fix.events.find(event => event.kind === 'trial');
    assert.deepEqual(trial && 'proofs' in trial ? trial.proofs[proof] : null, { executed: 1, failed: 0 }, 'the head\'s own run counts the proof passing');
  }
});

test(`${own} — a feature whose proof file is new on the head merges even though the behaviour it checks already holds on the base`, { timeout: 300_000 }, async () => {
  const repo = await repository(true, false, true);
  const feature = await merge(repo, 'feature');
  assert.equal(feature.outcome.outcome, 'merged', JSON.stringify(feature.outcome));
});

test(`${own} — the master guide's e2e rule says a feature's or bug's proofs must include one failing on the base tip, else the trial refuses it as not reproduced, and chores are exempt`, () => {
  const paragraph = masterGuide.split('\n').find(line => line.startsWith('Every item needs an `e2e:NAME` criterion')) ?? '';
  assert.match(paragraph, /A feature's or bug's proofs must include one that fails on the base tip, or the merge trial refuses it because the proof already passes before the change; chores are exempt\./);
});

test(`${own} — a bug item whose unit proof and E2E proof both pass on the base tip is refused as not reproduced naming both: the bound case is served from the base too`, { timeout: 300_000 }, async () => {
  const fixed = await repository(true, true);
  const bug = await merge(fixed, 'bug', [proof, e2eProof]);
  assert.equal(bug.outcome.outcome, 'refused', JSON.stringify(bug.outcome));
  assert.equal((bug.outcome as { reason: string }).reason, `${proofPassesOnBasePrefix}: ${proof}, ${e2eProof} already pass on the base tip ${fixed.base} without this change, so they show nothing the change does. Change tests/fix.test.ts, e2e/cases/home-shows-fix.json so a case fails on the base tip and passes with the change.`);
});

// An existing weak case is strengthened on the candidate, just as a UI regression repair is.
test('integration:candidate-e2e-on-base — edited cases and new or edited assertion scripts run against the unchanged base, then are removed before base checks', { timeout: 300_000 }, async () => {
  for (const modifiedScript of [false, true]) {
    const repo = await repository(false, true);
    const write = (path: string, content: string) => { mkdirSync(dirname(join(repo.root, path)), { recursive: true }); writeFileSync(join(repo.root, path), content); };
    const script = modifiedScript ? 'tests/returns.mjs' : 'e2e/returns.mjs';
    const oldCase = { ...homeCase, steps: [{ kind: 'http', method: 'GET', path: '/', status: 200 }] };
    // Serve the application's actual HTML; a candidate-only source file supplies the new UI.
    write('serve.js', `const fs = require('node:fs'); require('node:http').createServer((q, r) => { r.writeHead(200, {'Content-Type':'text/html'}); r.end(fs.existsSync('src/returns.html') ? fs.readFileSync('src/returns.html') : '<h1>Home</h1>'); }).listen(${servePort}, '127.0.0.1');`);
    write('e2e/cases/home-shows-fix.json', JSON.stringify(oldCase));
    if (modifiedScript) write(script, '// old weaker assertion\n');
    write('test.js', `const assert = require('node:assert/strict'), fs = require('node:fs');
      if (!fs.existsSync('src/returns.html')) {
        assert.deepEqual(JSON.parse(fs.readFileSync('e2e/cases/home-shows-fix.json')), ${JSON.stringify(oldCase)});
        ${modifiedScript ? `assert.equal(fs.readFileSync('${script}', 'utf8'), '// old weaker assertion\\n');` : `assert.equal(fs.existsSync('${script}'), false);`}
      }
      console.log('ok 1 - base checks see original proof files');`);
    git(repo.root, 'add', '-A'); git(repo.root, 'commit', '-qm', 'base with existing weak case');
    repo.base = git(repo.root, 'rev-parse', 'HEAD');
    write('src/returns.html', '<h1>Home</h1><section data-k="returns">Returns</section>');
    write(script, `import assert from 'node:assert/strict'; const html = await fetch(process.env.TARGET_URL).then(r => r.text()); assert.match(html, /data-k="returns"/, 'returns UI must exist');`);
    write('e2e/cases/home-shows-fix.json', JSON.stringify({ ...oldCase, steps: [...oldCase.steps, { kind: 'command', run: `node ${script}` }] }));
    git(repo.root, 'add', '-A'); git(repo.root, 'commit', '-qm', 'candidate strengthens existing case and adds returns UI');
    repo.head = git(repo.root, 'rev-parse', 'HEAD');
    git(repo.root, 'checkout', '-q', '--detach', repo.base);

    const base = await runTrial({ root: repo.root, base: await temporaryDirectory('candidate-e2e-base'), mergeSha: repo.base,
      e2eFrom: repo.head, e2eProofs: [e2eProof], changedFiles: [], timeoutMs: 120_000, environment: { PATH: process.env.PATH! }, run });
    assert.equal(base.e2e?.[0]?.executed, 1);
    assert.equal(base.e2e?.[0]?.failed, 1, 'candidate assertion fails against base HTML; added application files are not overlaid');
    assert.match(base.e2e?.[0]?.output?.join('\n') ?? '', /returns UI must exist/, 'the assertion itself ran on base');
    assert.deepEqual(base.tests.failed, [], 'later checks see restored case and scripts');
    assert.equal(base.tests.passed, 1);

    const fixed = await merge(repo, 'bug', [e2eProof]);
    assert.equal(fixed.outcome.outcome, 'merged', JSON.stringify(fixed.outcome));
    const trial = fixed.events.find(event => event.kind === 'trial');
    assert.deepEqual(trial && 'proofs' in trial ? trial.proofs[e2eProof] : null, { executed: 1, failed: 0 });

    // The very same strengthened case must still be refused once the UI already exists on base.
    repo.base = repo.head;
    const refused = await merge(repo, 'bug', [e2eProof]);
    assert.equal(refused.outcome.outcome, 'refused', JSON.stringify(refused.outcome));
    assert.match((refused.outcome as { reason: string }).reason, /already passes on the base tip/);
  }
});
