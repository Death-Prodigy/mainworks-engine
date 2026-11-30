import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { databaseUrl } from './helpers/postgres.js';
import { listen } from './helpers/http-server.js';
import { server } from '../src/server.js';
import { daemonStateSchema, emptyDaemonState, type DaemonState } from '../src/daemon/state.js';
import { daemonSummary } from '../src/daemon/run.js';
import { runCycle } from '../src/daemon/cycle.js';
import { type DaemonEffects } from '../src/daemon/effects.js';
import { daemonEffects } from '../src/daemon/effects.js';
import { mergeRecordKey, mergeWriterIdle, mergeWriterReads, mergeWriterReworkKey, mergeWriterSummary, replayUnconfirmed, snapshotLedger, trialFailureRework, type MergeWriterReads } from '../src/daemon/cycle-merge-writer.js';
import { emptyMergeWriterState, mergeWriterStateSchema } from '../src/daemon/merge-writer-state.js';
import { attributeFailures, baseFailureReason, countProofCases, criterionProofs, deployKeySshCommand, firstFailingAssertion, crashedProcessLine, firstParentHolds, mergeOne, mergeQueue, nextToMerge, parseBaseFailureReason, proofTestFiles, pushArgs, pushEnvironment, pushInheritedVariables, reconcileIntents, runMergeTrial, staleLeaseRejection, supersededIntentReason, trialFailureReason, unmovedTipReason, unpushedIntentReason, type MergePorts, type MergeRecordEvent, type MergeTrialRun } from '../src/merge-writer/executor.js';
import { defaultDeployKeyFile, defaultMergeWriterParallel, mergeWriterSettings, mergeWriterSettingsSchema } from '../src/master/merge-writer-settings.js';
import { deliveredReason, otherHeadRefusal, unheldShaRefusal, unintendedShaRefusal } from '../src/server/merge-record.js';
import { trialFailedGround } from '../src/model/rework-ground.js';
import type { MergeLedgerState } from '../src/model/merge-ledger.js';
import { masterConfigSchema } from '../src/master/profiles.js';
import { mergeLedgerRefusals, pushRefusal, trialRefusal, type Principal, type Work } from '../src/model.js';
import { Store, save } from '../src/store.js';
import { lockedWork } from '../src/store/locked-read.js';
import { Engine } from '../src/engine.js';
import { gitRunnerFor, type GitRunner } from '../src/merge-writer/local-observation.js';
import { completionBody } from '../src/cli/complete.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { git } from './helpers/git-repo.js';
import { workFixture } from './helpers/work-fixture.js';
import { isolatedTestEnvironment } from '../src/cli/test-isolation.js';
import { trialPhases, type TrialPhaseDurations } from '../src/merge-writer/trial.js';
import { runCommandStep, runProcess } from '../src/e2e/steps.js';

// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { api } from './helpers/api.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-1524: the control-plane merge executor — one serial queue, intent before push, the trial on the
// exact merged tree, the deploy-key push leased on the tested tip, and the reconcile of what a crash left open.

const root = fileURLToPath(new URL('..', import.meta.url));
const start = Date.parse('2030-04-01T00:00:00Z');
const minute = 60_000;
const iso = (at: number) => new Date(at).toISOString();
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const tip = sha('main-tip'), newerTip = sha('newer-tip');
const config = masterConfigSchema.parse({ version: 1, url: 'https://graphyard.example', credentialFile: '/outside/coordinator.token', cliPath: '/bin/graphyard',
  repository: 'owner/project', baseBranch: 'main', githubAppId: 1234, hostId: 'machine-a', masterAgentName: 'graphyard-master-project', workers: [], run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } });
const gates = (passed: Record<string, boolean>) => ['ready', 'build', 'review', 'test', 'merge'].map(name => ({ name, passed: passed[name] ?? false, reasons: passed[name] ?? false ? [] : [`${name} refused`] }));
const item = (fields: Record<string, unknown>) => workFixture({ priority: 1, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:item-works', 'integration:item-holds', 'manual:item-looks'] }],
  policy: { checks: ['test', 'typecheck'], review: true }, createdAt: iso(start), updatedAt: iso(start), stageEnteredAt: iso(start), epoch: 1,
  gates: gates({ ready: true, build: true, review: true, test: true }), stage: 'build', ...fields });
/** A control-plane candidate submitted `minutesAgo` minutes ago, its delta touching `files`. */
const submitted = (n: number, minutesAgo: number, files: string[] = ['src/app.ts'], fields: Record<string, unknown> = {}) => item({ id: `w${n}`, key: `GY-${n}`, stageEnteredAt: iso(start - minutesAgo * minute),
  submission: { epoch: 1, pr: n }, candidate: { sha: sha(`head${n}`), baseSha: tip, pr: n, branch: `graphyard/gy-${n}-1`, author: 'worker' },
  observation: { source: 'control-plane', candidate: { sha: sha(`head${n}`), baseSha: tip, pr: n, branch: `graphyard/gy-${n}-1`, author: 'worker' }, files, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false, baseTip: tip, baseTipContained: true, at: iso(start) }, ...fields });
const ledgerState = (key: string, n: number, state: MergeLedgerState['state'], fields: Partial<MergeLedgerState> = {}): MergeLedgerState =>
  ({ key, state, head: sha(`head${n}`), baseTip: tip, mergeSha: sha(`merge${n}`), risk: 'normal', intentAt: iso(start), pushedAt: null, observedTip: null, refusal: null, events: 1, ...fields });

test('unit:executor-serial-oldest-first — nextToMerge takes the oldest-submitted control-plane candidate whose build gate passes, one at a time; an item with an open intent or an unreconciled push blocks the queue, and a done, unsubmitted, GitHub-observed, reworked or trial-refused head has no turn', () => {
  const late = submitted(1, 5), early = submitted(2, 50), latest = submitted(3, 1);
  assert.equal(nextToMerge([late, early, latest], {}, start)?.key, 'GY-2', 'the oldest submission goes first');
  const queue = mergeQueue([late, early, latest], {}, start);
  assert.deepEqual(queue.queue.map(entry => [entry.key, entry.waitingMs]), [['GY-2', 50 * minute], ['GY-1', 5 * minute], ['GY-3', minute]]);
  assert.equal(queue.blockedBy, null);
  // An open intent, or a push nobody reconciled, holds the queue until reconcileIntents settles it: never two merges in flight.
  for (const state of ['intent', 'pushed'] as const) {
    const blocked = mergeQueue([late, early], { 'GY-1': ledgerState('GY-1', 1, state) }, start);
    assert.deepEqual([blocked.next, blocked.blockedBy], [null, 'GY-1'], `an item in state ${state} blocks the queue`);
    assert.equal(blocked.queue.length, 2, 'the queue is still reported');
  }
  assert.equal(nextToMerge([late, early], { 'GY-1': ledgerState('GY-1', 1, 'reconciled') }, start)?.key, 'GY-2', 'a reconciled merge blocks nothing');
  assert.equal(nextToMerge([late, early], { 'GY-2': ledgerState('GY-2', 2, 'refused', { refusal: { kind: 'merge', reason: unmovedTipReason('main', tip), cause: 'stale' } }) }, start)?.key, 'GY-2', 'a head refused because its push was rejected is queued again');
  assert.equal(nextToMerge([late, early], { 'GY-2': ledgerState('GY-2', 2, 'refused', { refusal: { kind: 'merge', reason: 'trial failed: tests tests/x.test.ts', cause: 'trial-failed' } }) }, start)?.key, 'GY-1', 'a head whose trial failed waits for its rework');
  assert.equal(nextToMerge([late, early], { 'GY-2': ledgerState('GY-2', 2, 'reconciled') }, start)?.key, 'GY-1', 'a head already reconciled has no turn');
  const github = submitted(4, 90, ['src/app.ts'], { observation: { candidate: { sha: sha('head4') }, checks: [], reviews: [], merged: false } });
  const reworked = submitted(5, 90, ['src/app.ts'], { reworkRequested: true }), done = submitted(6, 90, ['src/app.ts'], { stage: 'done' }), unsubmitted = item({ id: 'w7', key: 'GY-7' });
  const failing = submitted(8, 90, ['src/app.ts'], { gates: gates({ ready: true, review: true }) });
  assert.equal(nextToMerge([github, reworked, done, unsubmitted, failing, late], {}, start)?.key, 'GY-1', 'only a control-plane candidate with its build gate passed is owed a merge');
  assert.equal(nextToMerge([], {}, start), null);
});

test('unit:executor-trials-beside-review — the queue takes a head whose build gate passed whether its review gate has (GY-3164): the sensitive delta trials while still unapproved, and only a build-failed head is held out', () => {
  const sensitive = submitted(1, 60, ['src/store/schema.ts'], { gates: gates({ ready: true, build: true, test: true }) });
  // The served review gate passes a normal head reviewed after merge (GY-1525); the writer follows that gate (GY-1843).
  const normal = submitted(2, 10, ['src/app.ts'], { gates: gates({ ready: true, build: true, review: true, test: true }) });
  // GY-3164: the queue required build and review; now the build gate alone admits a head, so its trial runs beside its review.
  assert.equal(nextToMerge([sensitive, normal], {}, start)?.key, 'GY-1', 'the older sensitive head, its review gate unpassed, is still owed its trial');
  assert.equal(nextToMerge([{ ...normal, gates: gates({ ready: true, build: true, test: true }) } as Work], {}, start)?.key, 'GY-2', 'a head whose served review gate failed trials too; the landing, not the trial, holds for review');
  assert.equal(nextToMerge([{ ...normal, gates: gates({ ready: true, review: true, test: true }) } as Work], {}, start), null, 'a head whose build gate failed — worker verification not recorded — is not queued at all');
});

/** Ports that answer from memory and record every call in order. */
function fakePorts(options: { pushes?: ('pushed' | 'rejected')[]; holds?: (sha: string) => boolean; failTrial?: boolean | ((mergeSha: string) => boolean); conflict?: string[]; recordFails?: (event: MergeRecordEvent) => boolean; tips?: string[] } = {}) {
  const calls: string[] = [], events: MergeRecordEvent[] = [], recorded: { key: string; event: MergeRecordEvent }[] = [];
  let fetches = 0, trials = 0, pushed = 0;
  const pushes = options.pushes ?? ['pushed'];
  const fails = (mergeSha: string) => typeof options.failTrial === 'function' ? options.failTrial(mergeSha) : !!options.failTrial;
  const trialRun = (mergeSha: string): MergeTrialRun => ({ build: 'pass', tests: fails(mergeSha) ? { passed: 1, failed: ['tests/item.test.ts'], files: 2 } : { passed: 2, failed: [], files: 2 }, durationMs: 1000, logTail: '', files: ['tests/item.test.ts', 'tests/other.test.ts'], proofs: { 'integration:item-holds': { executed: 1, failed: 0 }, 'unit:item-works': { executed: 1, failed: fails(mergeSha) ? 1 : 0 } } });
  const ports: MergePorts = {
    baseBranch: 'main', now: () => start,
    fetch: async () => { calls.push('fetch'); const tips = options.tips ?? [tip]; return tips[Math.min(fetches++, tips.length - 1)]!; },
    merge: async (head, baseTip) => { calls.push(`merge:${head.slice(0, 6)}:${baseTip.slice(0, 6)}`); return options.conflict ? { conflict: options.conflict } : { mergeSha: sha(`merge:${head}:${baseTip}`), files: ['src/app.ts'] }; },
    trial: async mergeSha => { calls.push(`trial:${mergeSha.slice(0, 6)}`); trials++; return trialRun(mergeSha); },
    push: async (mergeSha, baseTip) => { calls.push(`push:${mergeSha.slice(0, 6)}:${baseTip.slice(0, 6)}`); return pushes[Math.min(pushed++, pushes.length - 1)]!; },
    holds: async sha => { calls.push(`holds:${sha.slice(0, 6)}`); return options.holds?.(sha) ?? false; },
    record: async (target, event) => { calls.push(`record:${event.kind}`); if (options.recordFails?.(event)) throw new Error(`killed before ${event.kind} was recorded`); events.push(event); recorded.push({ key: target.key, event }); },
  };
  /** The snapshot as the control plane would show it after these records: the item's ledger folded from them, and a reconciled item done. */
  const world = (work: Work[]) => work.map(entry => {
    let ledger: MergeLedgerState | null = entry.mergeLedger ?? null;
    for (const { event } of recorded.filter(row => row.key === entry.key)) {
      if (event.kind === 'intent') ledger = { key: entry.key, state: 'intent', head: event.head, baseTip: event.baseTip, mergeSha: event.mergeSha, risk: event.risk, intentAt: event.at, pushedAt: null, observedTip: null, refusal: null, events: (ledger?.events ?? 0) + 1 };
      else if (event.kind === 'pushed' && ledger) ledger = { ...ledger, state: 'pushed', pushedAt: event.pushedAt, events: ledger.events + 1 };
      else if (event.kind === 'reconciled' && ledger) ledger = { ...ledger, state: 'reconciled', observedTip: event.observedTip, events: ledger.events + 1 };
      else if (event.kind === 'refused') ledger = { key: entry.key, head: event.head, baseTip: null, mergeSha: null, risk: null, intentAt: null, pushedAt: null, observedTip: null, events: 1, ...ledger, state: 'refused', refusal: { kind: 'merge', reason: event.reason, ...(event.cause ? { cause: event.cause } : {}) } };
    }
    return { ...entry, mergeLedger: ledger, ...(ledger?.state === 'reconciled' ? { stage: 'done' } : {}) } as Work;
  });
  return { ports, calls, events, recorded, world, counts: () => ({ trials, pushes: pushed }) };
}

test('unit:executor-intent-recorded-before-push — mergeOne records intent, trial, pushed and reconciled in that order around the one push, the intent naming head, base tip, merge commit and risk; a conflict or a failed trial records a refusal naming the paths, build step or tests and pushes nothing; a head already pushed is only reconciled', async () => {
  const clean = fakePorts();
  const work = submitted(1, 10);
  const outcome = await mergeOne(clean.ports, work);
  const mergeSha = sha(`merge:${sha('head1')}:${tip}`);
  assert.deepEqual(outcome, { outcome: 'merged', mergeSha, baseTip: tip, observedTip: tip, pushes: 1 });
  assert.deepEqual(clean.calls, ['fetch', `merge:${sha('head1').slice(0, 6)}:${tip.slice(0, 6)}`, 'record:intent', `trial:${mergeSha.slice(0, 6)}`, 'record:trial', `push:${mergeSha.slice(0, 6)}:${tip.slice(0, 6)}`, 'record:pushed', 'fetch', 'record:reconciled']);
  assert.ok(clean.calls.indexOf('record:intent') < clean.calls.indexOf('trial:' + mergeSha.slice(0, 6)) && clean.calls.indexOf('record:intent') < clean.calls.findIndex(call => call.startsWith('push:')), 'the intent is on the ledger before the trial runs and before anything is pushed');
  assert.deepEqual(clean.events.map(event => event.kind), ['intent', 'trial', 'pushed', 'reconciled']);
  assert.deepEqual(clean.events[0], { kind: 'intent', head: sha('head1'), baseTip: tip, mergeSha, risk: 'normal', at: iso(start) });
  const trial = clean.events[1]!;
  assert.ok(trial.kind === 'trial' && trial.outcome === 'verdict' && trial.proofs['unit:item-works']?.executed === 1 && trial.files.length === 2, 'the trial record carries the per-proof counts and the files it ran');
  assert.deepEqual(clean.events[2], { kind: 'pushed', mergeSha, pushedAt: iso(start) });
  assert.deepEqual(clean.events[3], { kind: 'reconciled', mergeSha, observedTip: tip });
  // A sensitive delta is intended as such.
  const sensitive = fakePorts();
  await mergeOne(sensitive.ports, submitted(2, 10, ['src/store/schema.ts']));
  assert.equal((sensitive.events[0] as { risk: string }).risk, 'sensitive');
  // A failed trial: the refusal names the failing tests, nothing is pushed, and the trial record stands beside it.
  const failed = fakePorts({ failTrial: true });
  const refused = await mergeOne(failed.ports, work);
  assert.equal(refused.outcome, 'refused');
  assert.deepEqual(failed.events.map(event => event.kind), ['intent', 'trial', 'refused']);
  assert.deepEqual(failed.events[2], { kind: 'refused', head: sha('head1'), reason: 'trial failed: tests tests/item.test.ts', cause: 'trial-failed' });
  assert.ok(!failed.calls.some(call => call.startsWith('push:')), 'a failed trial pushes nothing');
  assert.equal(trialFailureReason({ run: { build: 'fail', tests: { passed: 0, failed: [], files: 0 } } }), 'trial failed: build step npm run build');
  assert.equal(trialFailureReason({ run: { build: 'pass', tests: { passed: 2, failed: [], files: 2 } } }), null);
  // A conflicting merge has no commit to intend: the refusal alone, naming the paths.
  const conflicted = fakePorts({ conflict: ['src/app.ts', 'docs/x.md'] });
  const conflict = await mergeOne(conflicted.ports, work);
  assert.deepEqual(conflict, { outcome: 'refused', reason: 'trial failed: the merge conflicts in src/app.ts, docs/x.md', cause: 'conflict', trial: null, conflict: ['src/app.ts', 'docs/x.md'] });
  assert.deepEqual(conflicted.events.map(event => event.kind), ['refused']);
  // Idempotent against the ledger: a head recorded pushed is fetched and reconciled, never pushed again; an open intent the base holds is recorded pushed then reconciled.
  const pushedBefore = fakePorts({ holds: () => true });
  const again = await mergeOne(pushedBefore.ports, { ...work, mergeLedger: ledgerState('GY-1', 1, 'pushed', { pushedAt: iso(start) }) } as Work);
  assert.deepEqual(again, { outcome: 'reconciled', mergeSha: sha('merge1'), observedTip: tip });
  assert.deepEqual(pushedBefore.calls, ['fetch', `holds:${sha('merge1').slice(0, 6)}`, 'fetch', 'record:reconciled']);
  const intended = fakePorts({ holds: () => true });
  await mergeOne(intended.ports, { ...work, mergeLedger: ledgerState('GY-1', 1, 'intent') } as Work);
  assert.deepEqual(intended.events.map(event => event.kind), ['pushed', 'reconciled']);
  const unheld = fakePorts({ holds: () => false });
  await mergeOne(unheld.ports, { ...work, mergeLedger: ledgerState('GY-1', 1, 'intent') } as Work);
  assert.deepEqual(unheld.events.map(event => event.kind), ['intent', 'trial', 'pushed', 'reconciled'], 'an open intent the base does not hold starts the merge over, with a new intent first');
  await assert.rejects(mergeOne(fakePorts({ holds: () => false }).ports, { ...work, mergeLedger: ledgerState('GY-1', 1, 'pushed', { pushedAt: iso(start) }) } as Work), /recorded pushed but main does not hold it/);
  await assert.rejects(mergeOne(clean.ports, item({ id: 'w9', key: 'GY-9' })), /no submitted candidate/);
});

test('unit:executor-moved-tip-lands-without-retrial — a push the tip moved under re-reads the tip and re-merges the same head onto it without another trial, recording the new intent before the leased push; a conflict on the moved tip is refused for rework; a rejection the re-read tip did not move under is refused naming the unmoved tip and stays queued', async () => {
  const work = submitted(1, 10);
  const moved = fakePorts({ pushes: ['rejected', 'rejected', 'pushed'], tips: [tip, newerTip, sha('tip3'), sha('tip3')] });
  const outcome = await mergeOne(moved.ports, work);
  const landed = sha(`merge:${sha('head1')}:${sha('tip3')}`);
  assert.deepEqual(outcome, { outcome: 'merged', mergeSha: landed, baseTip: sha('tip3'), observedTip: sha('tip3'), pushes: 3, untrialled: true });
  assert.deepEqual(moved.counts(), { trials: 1, pushes: 3 }, 'one trial, however often main moves');
  assert.deepEqual(moved.calls.filter(call => call.startsWith('merge:')).map(call => call.split(':')[2]), [tip, newerTip, sha('tip3')].map(entry => entry.slice(0, 6)), 'the same head is re-merged onto each tip it read');
  assert.deepEqual(moved.events.map(event => event.kind), ['intent', 'trial', 'intent', 'intent', 'pushed', 'reconciled'], 'each re-merge records its intent before its push');
  assert.ok(moved.calls.includes(`push:${landed.slice(0, 6)}:${sha('tip3').slice(0, 6)}`), 'the last push is leased on the tip it was merged onto');
  // A conflict on the moved tip returns the head for rework.
  let merges = 0;
  const conflicting = fakePorts({ pushes: ['rejected'], tips: [tip, newerTip] });
  const merge = conflicting.ports.merge;
  conflicting.ports.merge = async (head, baseTip, item) => merges++ ? { conflict: ['src/app.ts'] } : merge(head, baseTip, item);
  assert.deepEqual(await mergeOne(conflicting.ports, work), { outcome: 'refused', reason: 'trial failed: the merge conflicts in src/app.ts', cause: 'conflict', trial: null, conflict: ['src/app.ts'] });
  assert.deepEqual(conflicting.counts(), { trials: 1, pushes: 1 });
  // A rejection while the tip stood still (a branch rule, a hook) is not a moved tip: the head queued for a later cycle.
  const unmoved = fakePorts({ pushes: ['rejected'] });
  assert.deepEqual(await mergeOne(unmoved.ports, work), { outcome: 'requeued', reason: unmovedTipReason('main', tip), cause: 'stale', pushes: 1 });
  assert.deepEqual(unmoved.counts(), { trials: 1, pushes: 1 }, 'the unmoved tip is re-read, never re-trialled');
  assert.equal(unmoved.calls.filter(call => call === 'fetch').length, 2, 'the tip is read once before the merge and once after the rejection');
  assert.match(unmovedTipReason('main', tip), /^push rejected though main still stood at /);
  const unmovedState = ledgerState('GY-1', 1, 'refused', { refusal: { kind: 'merge', reason: unmovedTipReason('main', tip) } });
  assert.equal(nextToMerge([work], { 'GY-1': unmovedState }, start)?.key, 'GY-1', 'the head stays queued');
  assert.equal(trialFailedGround({ ...work, mergeLedger: unmovedState } as Work), null, 'an unmoved-tip refusal grounds no rework');
});

/** A child runner that records every call and answers git's reads; `answers` decides what each command returns or throws. */
function recordingRun(answers: (command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => string | Promise<string>) {
  const calls: { command: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const run: ChildRun = async (command, args, options) => { calls.push({ command, args, env: options?.env }); return answers(command, args, options); };
  return { calls, run };
}
const childFailure = (status: number, stdout: string, stderr: string) => Object.assign(new Error(`exit ${status}`), { status, stdout, stderr });

test('unit:executor-push-leased-deploy-key-only — the push is `git push origin --force-with-lease=refs/heads/BASE:<baseTip> <mergeSha>:refs/heads/BASE` with GIT_SSH_COMMAND naming the deploy key alone (IdentitiesOnly, accept-new) and an allowlisted child environment: no token, askpass, cloud secret, agent socket or Mainworks variable reaches it; only git\'s stale-lease wording (`stale info`) answers rejected, a remote\'s own rejection (a branch rule, a hook) and any other failure throw', async () => {
  const mergeSha = sha('merge1');
  const environment = { PATH: '/usr/bin', HOME: '/home/loop', LANG: 'C.UTF-8', GH_TOKEN: 'gh', GITHUB_TOKEN: 'ghs', GH_ENTERPRISE_TOKEN: 'ghe', GIT_ASKPASS: '/usr/bin/leak-askpass', AWS_SECRET_ACCESS_KEY: 'aws', NPM_TOKEN: 'npm', SSH_AUTH_SOCK: '/run/agent.sock', GIT_SSH_COMMAND: 'ssh -i /home/loop/.ssh/id_ed25519', GRAPHYARD_TOKEN_FILE: '/outside/token', GRAPHYARD_COORDINATOR_URL: 'https://x', HERDR_ENV: '1', GH_CONFIG_DIR: '/home/loop/.config/gh' };
  const env = pushEnvironment('/keys/deploy', environment);
  assert.equal(env.GIT_SSH_COMMAND, 'ssh -i /keys/deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new');
  assert.equal(deployKeySshCommand('/k'), 'ssh -i /k -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new');
  assert.deepEqual(Object.keys(env).sort(), ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_SSH_COMMAND', 'GIT_TERMINAL_PROMPT', 'HOME', 'LANG', 'PATH'], 'only the allowlisted variables are inherited: a credential under any other name is withheld, not only the denylisted ones');
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GIT_ASKPASS', 'AWS_SECRET_ACCESS_KEY', 'NPM_TOKEN', 'SSH_AUTH_SOCK', 'GRAPHYARD_TOKEN_FILE', 'HERDR_ENV', 'GH_CONFIG_DIR']) assert.equal(env[name], undefined, `${name} is withheld`);
  assert.ok(!pushInheritedVariables.some(name => /TOKEN|SECRET|KEY|PASS|SOCK|AUTH/i.test(name)), 'the allowlist names no credential-shaped variable');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0', 'the child never prompts for a credential');
  assert.deepEqual(pushArgs('main', tip, mergeSha), ['push', 'origin', `--force-with-lease=refs/heads/main:${tip}`, `${mergeSha}:refs/heads/main`]);
  let answer: 'ok' | 'stale' | 'broken' | 'rule' = 'ok';
  const ruleRejection = `To github.com:owner/project.git\n ! [remote rejected] ${mergeSha.slice(0, 7)} -> main (protected branch hook declined)\nerror: failed to push some refs to 'github.com:owner/project.git'`;
  const git = recordingRun((command, args) => {
    if (args.includes('push')) { if (answer === 'stale') throw childFailure(1, '', ` ! [rejected]        ${mergeSha.slice(0, 7)} -> main (stale info)\nerror: failed to push some refs to 'origin'`); if (answer === 'rule') throw childFailure(1, '', ruleRejection); if (answer === 'broken') throw childFailure(128, '', 'fatal: Could not read from remote repository.'); return ''; }
    if (args.includes('rev-parse')) return `${tip}\n`;
    return '';
  });
  const reads = mergeWriterReads(config, '/coordinator', git.run, { base: '/worktrees', record: async () => {},  environment });
  assert.equal(await reads.push(mergeSha, tip), 'pushed');
  const push = git.calls.find(call => call.args.includes('push'))!;
  assert.deepEqual([push.command, push.args], ['git', ['-C', '/coordinator', 'push', 'origin', `--force-with-lease=refs/heads/main:${tip}`, `${mergeSha}:refs/heads/main`]]);
  assert.deepEqual(push.env, env, 'the push child sees exactly the credential-free environment plus the deploy key');
  assert.equal(push.env!.GH_TOKEN, undefined); assert.equal(push.env!.SSH_AUTH_SOCK, undefined); assert.equal(push.env!.GRAPHYARD_TOKEN_FILE, undefined);
  answer = 'stale';
  assert.equal(await reads.push(mergeSha, tip), 'rejected', 'a lease the tip moved under is a rejection, not a failure');
  answer = 'broken';
  await assert.rejects(reads.push(mergeSha, tip), (error: { status?: number; stderr?: string }) => error.status === 128 && /Could not read from remote repository/.test(error.stderr ?? ''), 'any other failure is thrown as it came');
  answer = 'rule';
  await assert.rejects(reads.push(mergeSha, tip), (error: { status?: number; stderr?: string }) => error.status === 1 && /protected branch hook declined/.test(error.stderr ?? ''), "a remote's own rejection names no stale lease: it is thrown, never re-trialled as a moved tip");
  assert.equal(staleLeaseRejection(` ! [rejected]        abc1234 -> main (stale info)\nerror: failed to push some refs`), true);
  for (const other of [ruleRejection, ' ! [remote rejected] main -> main (pre-receive hook declined)', ' ! [rejected]        main -> main (fetch first)', ' ! [rejected]        main -> main (non-fast-forward)', 'fatal: Could not read from remote repository.', 'error: failed to push some refs: --force-with-lease']) assert.equal(staleLeaseRejection(other), false, `${other.split('\n')[0]} is no stale lease`);
  assert.equal(reads.baseBranch, 'main');
  assert.equal(await reads.fetch(), tip);
  const fetch = git.calls.find(call => call.args.includes('fetch'))!;
  assert.deepEqual(fetch.args, ['-C', '/coordinator', 'fetch', '--no-tags', 'origin', 'main'], 'only the base is fetched: the head is already in the shared object store');
  // The deploy key defaults to the install's, under ~/.config/graphyard/<install>/deploy-key, and `~/` is the home directory.
  assert.deepEqual(mergeWriterSettings({}, 'owner-project', '/home/loop'), { deployKeyFile: '/home/loop/.config/graphyard/owner-project/deploy-key', parallel: defaultMergeWriterParallel });
  assert.equal(defaultDeployKeyFile('owner-project', '/h'), '/h/.config/graphyard/owner-project/deploy-key');
  assert.deepEqual(mergeWriterSettings({ mergeWriter: { deployKeyFile: '~/keys/deploy', parallel: 2 } }, 'owner-project', '/home/loop'), { deployKeyFile: '/home/loop/keys/deploy', parallel: 2 });
  assert.deepEqual(mergeWriterSettings({ mergeWriter: mergeWriterSettingsSchema.parse({ retrials: 11 }) }, 'owner-project', '/home/loop').parallel, defaultMergeWriterParallel, 'the retired retrials key still loads and is ignored');
  assert.throws(() => mergeWriterSettingsSchema.parse({ parallel: 7 }));
  assert.deepEqual(mergeWriterSettingsSchema.parse({ futureSetting: '/k', retrials: 'retired' }), { futureSetting: '/k' }, 'future settings survive normalization; retired values do not');
  assert.equal(masterConfigSchema.parse({ ...config, run: { mergeWriter: { deployKeyFile: '/k' } } }).run.mergeWriter?.deployKeyFile, '/k', 'run.mergeWriter is a master.json setting');
});

test('unit:executor-trial-runs-criterion-tests — the trial\'s selection is the affected pre-merge files plus every test file whose cases carry one of the item\'s unit:/integration: proof ids (found by git grep at the merge commit), the run is read as TAP, and the record stores per-proof executed and failed counts beside the failing files', async () => {
  const mergeSha = sha('merge1');
  const grep = recordingRun((_command, args) => { if (args.includes('grep')) return `${mergeSha}:tests/proof.test.ts\n${mergeSha}:tests/a.test.ts\n`; return ''; });
  assert.deepEqual(await proofTestFiles(grep.run, '/coordinator', mergeSha, ['unit:alpha-works', 'integration:beta-holds']), ['tests/a.test.ts', 'tests/proof.test.ts']);
  assert.deepEqual(grep.calls[0]!.args, ['-C', '/coordinator', 'grep', '-l', '-F', '-e', 'unit:alpha-works', '-e', 'integration:beta-holds', mergeSha, '--', 'tests/*.test.ts']);
  assert.deepEqual(await proofTestFiles(recordingRun(() => { throw childFailure(1, '', ''); }).run, '/c', mergeSha, ['unit:none']), [], 'no match is no file');
  assert.deepEqual(await proofTestFiles(grep.run, '/c', mergeSha, []), []);
  assert.deepEqual(criterionProofs(item({})), ['unit:item-works', 'integration:item-holds'], 'manual proofs have no test file to run');
  // The trial itself, over a runner that answers each phase; the run-tests call gets the TAP reporter and the widened list.
  const base = await temporaryDirectory('merge-trial-base');
  const tapByFile: Record<string, string[]> = {
    'tests/a.test.ts': ['# Subtest: tests/a.test.ts', '    ok 1 - unit:alpha-works — the thing', '    not ok 2 - integration:beta-holds — more', '    1..2', 'not ok 1 - tests/a.test.ts'],
    'tests/proof.test.ts': ['# Subtest: tests/proof.test.ts', '    ok 1 - unit:alpha-works — again', '    ok 2 - unit:alpha-works-not-this — a longer title is another proof', '    1..2', 'ok 1 - tests/proof.test.ts'],
  };
  const tap = Object.values(tapByFile).flat().join('\n');
  let listed: string[] = [], runnerArgs: string[] = [];
  const runner = recordingRun(async (command, args) => {
    if (command === 'git' && args.includes('worktree') && args.includes('add')) {
      const worktree = args[args.indexOf('--detach') + 1]!;
      await mkdir(worktree, { recursive: true });
      await writeFile(join(worktree, 'graphyard.json'), readFileSync(new URL('../graphyard.json', import.meta.url), 'utf8'));
    }
    if (command === 'node' && args[0] === 'scripts/ci-tests.mjs') { assert.deepEqual(args.slice(1), ['affected', 'src/app.ts']); return 'affected: 1 of 5 test files are affected by 1 changed file(s)\ntests/a.test.ts\n'; }
    if (command === 'node' && args.includes('tests/helpers/run-tests.ts')) {
      runnerArgs = args;
      const group = (await readFile(args[args.indexOf('--files-from') + 1]!, 'utf8')).split('\n').filter(Boolean);
      listed.push(...group);
      const output = ['TAP version 13', ...group.flatMap(file => tapByFile[file]!), `1..${group.length}`, ''].join('\n');
      if (group.includes('tests/a.test.ts')) throw childFailure(1, output, '');
      return output;
    }
    return '';
  });
  const verdict = await runMergeTrial({ root: '/coordinator', base, mergeSha, changedFiles: ['src/app.ts'], proofs: ['unit:alpha-works', 'integration:beta-holds', 'unit:never-ran'], proofFiles: ['tests/a.test.ts', 'tests/proof.test.ts'], timeoutMs: 60_000, key: 'GY-1', temporaryRoots: [await temporaryDirectory('executor-trial')], checkoutRoots: [], run: runner.run, remove: async () => {}, cores: 2 });
  assert.deepEqual(listed.sort(), ['tests/a.test.ts', 'tests/proof.test.ts'], 'the affected file once, plus the proof file the selection lacked');
  assert.deepEqual(runnerArgs.slice(runnerArgs.indexOf('tests/helpers/run-tests.ts') + 1, runnerArgs.indexOf('--files-from')), ['--test-reporter=tap', '--test-reporter-destination=stdout'], 'the run is read as TAP');
  assert.deepEqual(verdict.proofs, { 'unit:alpha-works': { executed: 2, failed: 0 }, 'integration:beta-holds': { executed: 1, failed: 1 }, 'unit:never-ran': { executed: 0, failed: 0 } }, 'cases are attributed by title prefix, a proof whose name is a prefix of another counts only its own');
  assert.deepEqual([verdict.build, verdict.tests], ['pass', { passed: 1, failed: ['tests/a.test.ts'], files: 2 }]);
  assert.deepEqual(verdict.files, ['tests/a.test.ts', 'tests/proof.test.ts']);
  assert.match(trialFailureReason({ run: verdict })!, /^trial failed: tests tests\/a\.test\.ts\nfailing tests: integration:beta-holds — more\nlog tail:\n/);
  assert.deepEqual(countProofCases(tap, 'integration:beta-holds'), { executed: 1, failed: 1, skipped: 0 });
  assert.deepEqual(countProofCases('ok 1 - unit:x # SKIP later\n', 'unit:x'), { executed: 0, failed: 0, skipped: 1 });
  const phases = runner.calls.map(call => `${call.command} ${call.args.slice(0, 2).join(' ')}`);
  assert.ok(phases.some(phase => phase.startsWith('npm run')) && phases.some(phase => phase.startsWith('git -C')), `build and checkout ran: ${phases.join('; ')}`);
});

test('unit:base-failure-reason-carries-crash-detail — a trial whose base run exits with a crashed test database is attributed to the base with the refusal naming the crashed process line and the first failing case\'s assertion text, so the next operator reads the reason instead of the journal; the detail parses back out of the reason and the file and test lists make room for it (GY-2954)', async () => {
  const head = sha('head-crash'), baseTip = sha('base-crash');
  const file = 'tests/registry.test.ts', caseTitle = 'integration:registry-model — the control plane stores runtimes with launch contracts';
  const crashLine = 'Process 672520 (postgres) of user 1000 dumped core.';
  const assertion = 'Error: listen EINVAL: invalid argument /var/tmp/gy-t/mainworks-keyring-probe-backoff-x/graphyard-secrets-bus';
  const refused = (error: string) => `TAP version 13\n# Subtest: ${file}\n    not ok 1 - ${caseTitle}\n      ---\n      failureType: \'testCodeFailure\'\n      error: \'${error}\'\n      ...\n    1..1\nnot ok 2 - ${file}\n  ---\n  error: \'1 test failed\'\n  ...\n1..2\n`;
  const first: MergeTrialRun = { build: 'pass', tests: { passed: 0, failed: [file], files: 1 }, durationMs: 1, logTail: '', files: [file], proofs: {} };
  const runs: string[] = [];
  const attributed = await attributeFailures(first, refused('Error: connect ECONNREFUSED 127.0.0.1:15438'),
    { root: '/coordinator', base: '/coordinator', mergeSha: head, changedFiles: ['src/a.ts'], proofs: [], proofFiles: [], baseTip, timeoutMs: 60_000 },
    async () => '',
    async (commit, files) => {
      runs.push(`${commit.slice(0, 8)}:${files.join(',')}`);
      return commit === baseTip
        ? { run: { build: 'pass', tests: { passed: 0, failed: [file], files: 1 }, durationMs: 1, logTail: `Oct 24 09:46:58 vishrog systemd-coredump[673273]: ${crashLine}`, runnerExit: 1 }, tap: refused(assertion) }
        : { run: { build: 'pass', tests: { passed: 0, failed: [file], files: 1 }, durationMs: 1, logTail: '' }, tap: refused('Error: connect ECONNREFUSED 127.0.0.1:15438') };
    });
  assert.deepEqual(runs, [`${head.slice(0, 8)}:${file}`, `${baseTip.slice(0, 8)}:${file}`], 'the failing file reran on the head, then ran on the base tip');
  assert.ok(attributed.base, 'the failure is the base\'s');
  assert.equal(attributed.base!.crash, crashLine, 'the base run\'s crashed process line rides on the verdict');
  assert.equal(attributed.base!.assertion, assertion, 'so does the first failing case\'s assertion text');
  const reason = baseFailureReason(attributed.base!);
  assert.match(reason, /^base failure: tests tests\/registry\.test\.ts fail on the base tip /);
  assert.ok(reason.includes(crashLine), `the reason names the crashed process: ${reason}`);
  assert.ok(reason.includes(assertion), `the reason names the first failing case\'s assertion: ${reason}`);
  const parsed = parseBaseFailureReason(reason);
  assert.ok(parsed, 'the reason parses back');
  assert.deepEqual([parsed!.tip, parsed!.files, parsed!.tests], [baseTip, [file], [caseTitle]], 'the tests list parses back without the detail riding in it');
  assert.deepEqual([parsed!.crash, parsed!.assertion], [crashLine, assertion]);
  // A base run that named no crash keeps the reason as it was: files, tip, tests.
  const plain = baseFailureReason({ tip: baseTip, files: [file], tests: [caseTitle] });
  assert.equal(plain, `base failure: tests ${file} fail on the base tip ${baseTip} too: ${caseTitle}`);
  assert.deepEqual(parseBaseFailureReason(plain)!.tests, [caseTitle]);
  // The ordinary base failure — a plain assertion, no crash anywhere in the output — never claims a
  // crashed process: the detail is labeled for what it is, and an assertion-only detail parses back
  // as the assertion, never as a crash.
  const ordinary = baseFailureReason({ tip: baseTip, files: [file], tests: [caseTitle], assertion });
  assert.ok(!ordinary.includes('crashed process'), `the ordinary base failure names no crash: ${ordinary}`);
  assert.ok(ordinary.includes(assertion), `it still names the first failing case's assertion: ${ordinary}`);
  const ordinaryParsed = parseBaseFailureReason(ordinary)!;
  assert.deepEqual([ordinaryParsed.tip, ordinaryParsed.files, ordinaryParsed.tests], [baseTip, [file], [caseTitle]]);
  assert.deepEqual([ordinaryParsed.crash, ordinaryParsed.assertion], [undefined, assertion], 'an assertion-only detail is the assertion, not a crash');
  assert.equal(crashedProcessLine('no crash named here\n'), null, 'no crashed process line, no detail');
  assert.equal(crashedProcessLine('Process 672520 of user 1000 has finished\n'), null, 'a line that merely starts "Process 123" names no crash');
  assert.equal(crashedProcessLine('2026-10-24T09:46:58Z PANIC:  could not write to file "x"\n'), 'PANIC:  could not write to file "x"', 'the database\'s own PANIC still rides');
  assert.equal(firstFailingAssertion('TAP version 13\nok 1 - the only case\n1..1\n'), null, 'no failing case, no assertion');
  // node's TAP reporter writes multi-line assertion messages as `error: |-` over indented lines: the first such line is the text.
  const multiline = firstFailingAssertion(['TAP version 13', `# Subtest: ${file}`, `    not ok 1 - ${caseTitle}`, '      ---', '      error: |-', '        Expected values to be strictly equal:', '          \'one\' !== \'two\'', '      ...', '    1..1', '1..1', ''].join('\n'));
  assert.equal(multiline, 'Expected values to be strictly equal:', 'a block scalar carries its first non-empty indented line');
});

// ——— The step in a cycle, over injected reads ———
/** The key of the merge in flight, read without narrowing the state for the assertions that follow. */
const inFlightKey = (state: DaemonState) => (state.mergeWriter.inFlight as { key: string } | null)?.key ?? null;
const githubDouble = new Proxy({}, { get: (_, name) => { throw new Error(`the merge writer step called GitHub (${String(name)})`); } });
function effectsFor(world: { work: () => Work[] | Promise<Work[]>; now: () => number; mergeWriter: MergeWriterReads | null | undefined; rework?: DaemonEffects['rework'] }) {
  return {
    agents: () => [], herdr: () => ({ agents: [], available: true }), credentials: async () => ({}),
    snapshot: async () => ({ work: await world.work(), now: iso(world.now()) }),
    closeSession: () => {}, dispatch: async () => {},
    persist: async () => {},
    github: githubDouble, merge: githubDouble, mergeWriter: world.mergeWriter, ...(world.rework ? { rework: world.rework } : {}),
  } as unknown as DaemonEffects;
}

test('unit:merge-executor — the step runs right after the merge step and does nothing without its reads; under control-plane it reconciles open intents, reports the queue and merges one head beside the cycle, then requests the rework a failed trial grounds', async () => {
  const work = [submitted(2, 5), submitted(1, 30)], now = () => start;
  const bare = emptyDaemonState(config);
  await runCycle(config, bare, effectsFor({ work: () => work, now, mergeWriter: null }), now);
  assert.deepEqual(bare.mergeWriter, emptyMergeWriterState());
  // Under control-plane: the queue is reported oldest first, the oldest head is merged beside the cycle, and the next cycle records it.
  const on = fakePorts();
  const live = emptyDaemonState(config);
  const effects = effectsFor({ work: () => on.world(work), now, mergeWriter: on.ports });
  await runCycle(config, live, effects, now);
  assert.deepEqual(live.mergeWriter.queue.map(entry => entry.key), ['GY-1', 'GY-2']);
  assert.equal(inFlightKey(live), 'GY-1');
  await mergeWriterIdle(live);
  const recorded = await runCycle(config, live, effects, now);
  assert.equal(live.mergeWriter.lastMergeAt, iso(start));
  assert.ok(recorded.actions.some(action => action.state === 'done' && /^Merged GY-1 head/.test(action.detail)), JSON.stringify(recorded.actions.map(action => action.detail)));
  assert.deepEqual(on.events.slice(0, 4).map(event => event.kind), ['intent', 'trial', 'pushed', 'reconciled']);
  // GY-3965: the cycle that lands a merge starts the next head's trial.
  assert.deepEqual([live.mergeWriter.queue.map(entry => entry.key), inFlightKey(live)], [['GY-2'], 'GY-2'], 'the delivered head leaves the queue and the next one is merged, one at a time');
  await mergeWriterIdle(live);
  await runCycle(config, live, effects, now);
  await runCycle(config, live, effects, now);
  assert.deepEqual([live.mergeWriter.queue, live.mergeWriter.inFlight, on.recorded.filter(row => row.event.kind === 'reconciled').map(row => row.key)], [[], null, ['GY-1', 'GY-2']]);
  assert.deepEqual(daemonStateSchema.parse(JSON.parse(JSON.stringify(live))).mergeWriter, live.mergeWriter, 'the state round-trips through the daemon state schema');
  // An open intent on the snapshot is reconciled before any new merge: nothing starts that cycle.
  const crashed = fakePorts({ holds: () => true });
  const reconcile = emptyDaemonState(config);
  const withIntent = [{ ...work[1]!, mergeLedger: ledgerState('GY-1', 1, 'intent') } as Work, work[0]!];
  const settled = await runCycle(config, reconcile, effectsFor({ work: () => withIntent, now, mergeWriter: crashed.ports }), now);
  assert.deepEqual(crashed.events.map(event => event.kind), ['pushed', 'reconciled'], 'the held intent is recorded pushed and reconciled, without a push');
  assert.equal(reconcile.mergeWriter.inFlight, null, 'no new merge starts in the cycle that reconciled');
  assert.ok(settled.actions.some(action => /^Reconciled an open intent of GY-1/.test(action.detail)));
  assert.equal(reconcile.mergeWriter.lastMergeAt, iso(start));
  // A trial that fails: the refusal is kept, and the rework it grounds is applied.
  const failing = fakePorts({ failTrial: true });
  const decided: { key: string; reason: string }[] = [];
  const reworked = emptyDaemonState(config);
  const failingEffects = effectsFor({ work: () => work, now, mergeWriter: failing.ports, rework: async (target, reason) => { decided.push({ key: target.key, reason }); } });
  await runCycle(config, reworked, failingEffects, now); await mergeWriterIdle(reworked);
  const refusedCycle = await runCycle(config, reworked, failingEffects, now);
  assert.deepEqual(reworked.mergeWriter.refusals.map(entry => [entry.key, entry.reason]), [['GY-1', 'trial failed: tests tests/item.test.ts']]);
  assert.deepEqual(decided, [{ key: 'GY-1', reason: trialFailureRework(work[1]!, sha('head1'), 'trial failed: tests tests/item.test.ts').reason }]);
  assert.ok(refusedCycle.actions.some(action => action.state === 'failed' && /refused: trial failed: tests tests\/item\.test\.ts/.test(action.detail)));
  assert.deepEqual(reworked.mergeWriter.reworks, [], 'a confirmed request owes nothing');
  assert.ok(refusedCycle.actions.some(action => action.state === 'done' && /^Returned GY-1 to a worker on the merge writer's refusal of head/.test(action.detail)));
  // A push rejected on a tip that did not move leaves the head queued and asks for no rework.
  const moved = fakePorts({ pushes: ['rejected'] });
  const requeued = emptyDaemonState(config); decided.length = 0;
  const movedEffects = effectsFor({ work: () => work, now, mergeWriter: moved.ports, rework: async (target, reason) => { decided.push({ key: target.key, reason }); } });
  await runCycle(config, requeued, movedEffects, now); await mergeWriterIdle(requeued); await runCycle(config, requeued, movedEffects, now);
  assert.deepEqual([decided, requeued.mergeWriter.refusals[0]?.reason], [[], unmovedTipReason('main', tip)]);
});

test('integration:executor-trial-failure-rework-no-approver — a rework the plane fails is kept on state.mergeWriter.reworks and applied again every cycle until it lands, exactly once; one the snapshot shows applied (the item reworked, on a new head or done) is settled without a request; without the master identity it waits, naming the command', async () => {
  const work = [submitted(1, 30), submitted(2, 5)], now = () => start;
  const failing = fakePorts({ failTrial: mergeSha => mergeSha === sha(`merge:${sha('head1')}:${tip}`) });
  let refuse = 2;
  const decided: { key: string }[] = [];
  const rework: DaemonEffects['rework'] = async target => { if (refuse-- > 0) throw new Error('route down (HTTP 503)'); decided.push({ key: target.key });
    // The applied rework shows on the snapshot the next cycle reads: the item is returned to a worker.
    const applied = work.find(entry => entry.key === target.key); if (applied) (applied as { reworkRequested?: boolean }).reworkRequested = true; };
  const state = emptyDaemonState(config);
  const effects = effectsFor({ work: () => failing.world(work), now, mergeWriter: failing.ports, rework });
  await runCycle(config, state, effects, now); await mergeWriterIdle(state);
  const first = await runCycle(config, state, effects, now);
  assert.deepEqual(decided, [], 'the first request failed');
  assert.deepEqual(state.mergeWriter.reworks.map(entry => [entry.key, entry.head, entry.attempts, entry.lastError]), [['GY-1', sha('head1'), 1, 'route down (HTTP 503)']], 'the rework is kept with its failure');
  const key = mergeWriterReworkKey('GY-1', sha('head1'));
  assert.ok(first.actions.some(action => action.state === 'failed' && /was not applied \(attempt 1\); it is applied again next cycle: route down/.test(action.detail)), JSON.stringify(first.actions.map(action => action.detail)));
  assert.equal(daemonStateSchema.parse(JSON.parse(JSON.stringify(state))).mergeWriter.reworks.length, 1, 'the pending rework survives a restart through the persisted state');
  // The refused head is out of the queue; the second item is merged meanwhile, and the pending request is retried each cycle.
  assert.equal(inFlightKey(state), 'GY-2');
  await mergeWriterIdle(state);
  const second = await runCycle(config, state, effects, now);
  assert.ok(second.actions.some(action => action.state === 'done' && /^Merged GY-2 head/.test(action.detail)), 'the clean head behind it was merged meanwhile');
  assert.equal(state.mergeWriter.reworks[0]?.attempts, 2);
  assert.ok(second.actions.some(action => action.state === 'failed' && /\(attempt 2\)/.test(action.detail)));
  const third = await runCycle(config, state, effects, now);
  assert.deepEqual(decided, [{ key: 'GY-1' }], 'the third cycle\'s rework succeeded; it was applied once');
  assert.deepEqual(state.mergeWriter.reworks, [], 'confirmed, the rework is owed no more');
  assert.equal(state.actions[key]?.state, 'done');
  assert.ok(third.actions.some(action => /^Returned GY-1 to a worker on the merge writer's refusal of head/.test(action.detail)));
  await runCycle(config, state, effects, now);
  assert.equal(decided.length, 1, 'no further request once confirmed');
  // The server applied an earlier request whose answer was lost: the snapshot shows the item reworked, and nothing is requested.
  const lost = emptyDaemonState(config);
  lost.mergeWriter.reworks = [{ key: 'GY-1', id: 'w1', head: sha('head1'), reason: 'trial failed: tests tests/item.test.ts', cause: 'trial-failed', refusedAt: iso(start), attempts: 3, lastError: 'route down' }, { key: 'GY-2', id: 'w2', head: sha('head2'), reason: 'trial failed: tests tests/item.test.ts', cause: 'trial-failed', refusedAt: iso(start), attempts: 1, lastError: null }];
  const applied = [{ ...work[0]!, reworkRequested: true } as Work, { ...work[1]!, candidate: { ...work[1]!.candidate!, sha: sha('head2-next') } } as Work];
  const settled = await runCycle(config, lost, effectsFor({ work: () => applied, now, mergeWriter: fakePorts().ports, rework }), now);
  assert.deepEqual([lost.mergeWriter.reworks, decided.length], [[], 1], 'both are settled without a request');
  assert.ok(settled.actions.some(action => /grounds is applied: the snapshot shows the item returned to a worker/.test(action.detail)) && settled.actions.some(action => /the snapshot shows the item on a new head/.test(action.detail)), JSON.stringify(settled.actions.map(action => action.detail)));
  // Without the master identity the record waits, naming the command the operator runs. A fresh
  // snapshot: the item above was returned to a worker when its request was confirmed.
  const waiting = emptyDaemonState(config);
  waiting.mergeWriter.reworks = [{ key: 'GY-1', id: 'w1', head: sha('head1'), reason: 'trial failed: tests tests/item.test.ts', cause: 'trial-failed', refusedAt: iso(start), attempts: 0, lastError: null }];
  const waited = await runCycle(config, waiting, effectsFor({ work: () => [submitted(1, 30)], now, mergeWriter: fakePorts().ports }), now);
  assert.equal(waiting.mergeWriter.reworks[0]?.lastError, 'this loop runs without the master identity');
  assert.ok(waited.actions.some(action => action.state === 'failed' && /mainworks master rework GY-1 REASON/.test(action.detail)), JSON.stringify(waited.actions.map(action => action.detail)));
});

test('unit:merge-writer-status — master status and the daemon summary show mergeWriter.queue (oldest first), inFlight, lastMergeAt and refusals; the loop\'s own effects wire the reads with the merge-record post under one key per step; docs/delivery-redesign.md Merge writer states the sequence and the reconcile rule within 80 net words', async () => {
  const state = emptyDaemonState(config);
  state.mergeWriter = { lastMergeAt: iso(start), queue: [{ key: 'GY-2', id: 'w2', head: sha('head2'), submittedAt: iso(start - minute), waitingMs: minute }], inFlight: { key: 'GY-1', id: 'w1', head: sha('head1'), startedAt: iso(start) }, refusals: [{ key: 'GY-3', head: sha('head3'), reason: unmovedTipReason('main', tip), at: iso(start) }], reworks: [{ key: 'GY-3', id: 'w3', head: sha('head3'), reason: 'trial failed: tests tests/x.test.ts', refusedAt: iso(start), attempts: 2, lastError: 'route down' }] };
  const summary = daemonSummary(state, start, config.run.intervalSeconds * 1000, config.hostId);
  assert.deepEqual(summary.mergeWriter, mergeWriterSummary(state.mergeWriter, start));
  assert.deepEqual(summary.mergeWriter.queue.map(entry => entry.key), ['GY-2']);
  assert.equal(summary.mergeWriter.inFlight?.key, 'GY-1');
  assert.deepEqual(summary.mergeWriter.reworks.map(entry => [entry.key, entry.attempts, entry.lastError]), [['GY-3', 2, 'route down']], 'the reworks still owed are shown with their attempts');
  assert.deepEqual(mergeWriterSummary(undefined), { queue: [], inFlight: null, lastMergeAt: null, refusals: [], reworks: [] });
  assert.match(readFileSync(`${root}src/cli/master-status.ts`, 'utf8'), /mergeWriterSummary\(state\?\.mergeWriter, now\)/, 'master status prints the section');
  assert.throws(() => mergeWriterStateSchema.parse({ queue: Array.from({ length: 51 }, () => state.mergeWriter.queue[0]) }), 'the queue keeps at most 50');
  assert.deepEqual(emptyDaemonState(config).mergeWriter, { lastMergeAt: null, queue: [], inFlight: null, refusals: [], reworks: [] });
  // The loop's effects: the reads over the coordinator checkout, each step posted as the coordinator under its own key.
  const posted: { path: string; data: unknown; key?: string }[] = [];
  const git = recordingRun(() => `${tip}\n`);
  const credentialFile = join(await temporaryDirectory('merge-writer-credential'), 'coordinator.token');
  await writeFile(credentialFile, `${'c'.repeat(48)}\n`, { mode: 0o600 });
  const wired = daemonEffects('/coordinator', { ...config, credentialFile }, { snapshot: async () => ({ work: [], now: iso(start) }), mutate: async (path, data, key) => { posted.push({ path, data, key }); return {}; }, run: git.run, fetcher: (async () => { throw new Error('the merger is never read from the plane'); }) as typeof fetch });
  assert.ok(wired.mergeWriter, 'the loop wires the merge writer reads');
  const event: MergeRecordEvent = { kind: 'pushed', mergeSha: sha('merge1'), pushedAt: iso(start) };
  await wired.mergeWriter!.record(item({ id: 'w1', key: 'GY-1' }), event);
  assert.deepEqual(posted, [{ path: 'work/w1/merge-record', data: event, key: mergeRecordKey({ id: 'w1' }, event) }]);
  assert.equal(mergeRecordKey({ id: 'w1' }, event), `merge-record:w1:pushed:${sha('merge1')}`);
  assert.equal(mergeRecordKey({ id: 'w1' }, { kind: 'refused', head: sha('head1'), reason: 'x', cause: 'stale' }), `merge-record:w1:refused:${sha('head1')}:refused`);
  assert.equal(wired.mergeWriter!.parallel, defaultMergeWriterParallel);
});

// ——— Against a real control plane and a bare origin ———
const repository = 'owner/project';
const admin: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const coordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
const worker: Principal = { id: 'implementer', role: 'worker' };
const credentials = [admin, coordinator, worker].map(principal => ({ ...principal, token: `${principal.id}-token-${'x'.repeat(32)}` }));
const token = (principal: Principal) => credentials.find(credential => credential.id === principal.id)!.token;
let store: Store, engine: Engine, url: string;
let fixtureRoot: string, origin: string, checkout: string, worktreeBase: string, baseTip: string;
const heads: Record<number, string> = {};
const gitIdentity = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const gitAsync = (cwd: string, ...args: string[]) => new Promise<string>((resolve, reject) => {
  execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...gitIdentity } }, (err, stdout, stderr) =>
    err ? reject(Object.assign(err, { stderr })) : resolve(stdout.trim()));
});
const fastImportStream = (commits: { ref: string; from?: string; mark?: number; message: string; files: Record<string, string> }[]) => {
  const parts: string[] = [];
  let ts = 1900000000;
  for (const spec of commits) {
    const msg = Buffer.from(`${spec.message}\n`);
    parts.push(`commit ${spec.ref}\n`);
    if (spec.mark !== undefined) parts.push(`mark :${spec.mark}\n`);
    parts.push(`author t <t@t> ${ts} +0000\ncommitter t <t@t> ${ts++} +0000\ndata ${msg.length}\n${spec.message}\n`);
    if (spec.from) parts.push(`from ${spec.from}\n`);
    for (const [path, text] of Object.entries(spec.files)) {
      const buf = Buffer.from(text);
      parts.push(`M 100644 inline ${path}\ndata ${buf.length}\n${text}\n`);
    }
  }
  return parts.join('');
};
function gitStdin(cwd: string, args: string[], input: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], { stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, ...gitIdentity } });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`git ${args[0]} exited ${code}: ${stderr}`)));
    child.stdin.end(input);
  });
}
const fastImport = (cwd: string, commits: Parameters<typeof fastImportStream>[0]) =>
  gitStdin(cwd, ['fast-import', '--quiet'], fastImportStream(commits));
async function commitOn(cwd: string, ref: string, parent: string, files: Record<string, string>, message: string) {
  await fastImport(cwd, [{ ref, from: parent, files, message }]);
  return gitAsync(cwd, 'rev-parse', ref);
}
async function seedFixtureRepo(root: string, branches: readonly (readonly [number, string])[] = []) {
  const checkoutDir = join(root, 'checkout'), originDir = join(root, 'origin.git'), managedDir = join(root, 'managed');
  await Promise.all([mkdir(checkoutDir, { recursive: true }), mkdir(originDir, { recursive: true })]);
  await Promise.all([gitAsync(checkoutDir, 'init', '-q', '-b', 'main'), gitAsync(originDir, 'init', '-q', '--bare', '-b', 'main')]);
  const configPath = join(checkoutDir, '.git', 'config');
  await writeFile(configPath, `${await readFile(configPath, 'utf8')}[user]\n\tname = t\n\temail = t@t\n[commit]\n\tgpgsign = false\n[remote "origin"]\n\turl = ${originDir}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  await fastImport(checkoutDir, [
    { ref: 'refs/heads/main', mark: 1, message: 'base', files: { 'README.md': '# Fixture\n' } },
    { ref: 'refs/heads/main', mark: 2, from: ':1', message: 'app', files: { 'src/app.ts': 'export const app = 1;\n' } },
    { ref: 'refs/heads/main', mark: 3, from: ':2', message: 'test', files: { 'tests/app.test.ts': "import { test } from 'node:test';\ntest('unit:app-works — the app answers', () => {});\n" } },
    ...branches.map(([n, file]) => ({ ref: `refs/heads/graphyard/gy-${n}-1`, from: ':3', message: `change ${n}`, files: { [file]: `export const value = ${n};\n` } })),
  ]);
  await gitAsync(checkoutDir, 'push', '-q', '-u', 'origin', 'main');
  const refs = ['refs/remotes/origin/main', ...branches.map(([n]) => `refs/heads/graphyard/gy-${n}-1`)];
  const shas = (await gitAsync(checkoutDir, 'rev-parse', ...refs)).split('\n');
  const branchHeads: Record<number, string> = {};
  branches.forEach(([n], i) => { branchHeads[n] = shas[i + 1]!; });
  return { checkout: checkoutDir, origin: originDir, worktreeBase: managedDir, baseTip: shas[0]!, heads: branchHeads };
}
let templateDbName = '', templateAdminUrl = '', templateRepoRoot = '', templateBaseTip = '';
let templateAdminClient: pg.Client | undefined;
let templateReady: Promise<void> | undefined;
let cloneChain: Promise<unknown> = Promise.resolve();
function ensureTemplate() {
  return templateReady ??= (async () => {
    const [tplUrl, tplRoot] = await Promise.all([
      databaseUrl('merge_exec_tpl'),
      temporaryDirectory('merge-exec-tpl-repo').then(dir => realpath(dir)),
    ]);
    templateRepoRoot = tplRoot;
    const tplStore = new Store(tplUrl);
    const [, seeded] = await Promise.all([tplStore.init(), seedFixtureRepo(tplRoot)]);
    templateBaseTip = seeded.baseTip;
    await tplStore.close();
    const parsed = new URL(tplUrl);
    templateDbName = parsed.pathname.slice(1);
    parsed.pathname = '/postgres';
    templateAdminUrl = parsed.href;
    templateAdminClient = new pg.Client({ connectionString: templateAdminUrl });
    await templateAdminClient.connect();
  })();
}
async function cloneDatabase(label: string): Promise<Store> {
  await ensureTemplate();
  const name = `${label.replace(/[^a-z0-9_]/gi, '_').slice(0, 24)}_${randomUUID().replaceAll('-', '')}`;
  const job = cloneChain.then(() => templateAdminClient!.query(`CREATE DATABASE "${name}" TEMPLATE "${templateDbName}"`));
  cloneChain = job.catch(() => {});
  await job;
  const dbUrl = new URL(templateAdminUrl);
  dbUrl.pathname = `/${name}`;
  return new Store(dbUrl.href);
}
async function cloneFixtureRepo(root: string) {
  await ensureTemplate();
  const checkoutDir = join(root, 'checkout'), originDir = join(root, 'origin.git'), managedDir = join(root, 'managed');
  await cp(templateRepoRoot, root, { recursive: true });
  const configPath = join(checkoutDir, '.git', 'config');
  const text = await readFile(configPath, 'utf8');
  await writeFile(configPath, text.replace(join(templateRepoRoot, 'origin.git'), originDir));
  return { checkout: checkoutDir, origin: originDir, worktreeBase: managedDir, baseTip: templateBaseTip };
}
async function dbEndpoint(label: string, runner: GitRunner) {
  const localStore = await cloneDatabase(label);
  const localEngine = new Engine(localStore, 120, repository);
  localEngine.gitRunner = runner;
  localEngine.baseBranch = 'main';
  const bound = await listen(server(localEngine, credentials));
  const localRequest = (credential: string, path: string, body?: unknown, key?: string, method = 'POST') => api(bound.url, credential, path, { method, body, key });
  const localRecord: MergePorts['record'] = async (work, event) => {
    const answer = await localRequest(token(coordinator), `work/${work.id}/merge-record`, event, mergeRecordKey(work, event));
    if (answer.status !== 200) throw Object.assign(new Error(`merge-record ${event.kind} refused (${answer.status}): ${JSON.stringify(answer.body)}`), { status: answer.status });
    return answer.body;
  };
  return {
    store: localStore, engine: localEngine, request: localRequest, record: localRecord,
    document: async (id: string) => (await localStore.workDocument(id))!,
    ledgerKinds: async (id: string) => (await localStore.pool.query("SELECT kind FROM events WHERE work_id=$1 AND kind LIKE 'merge%' ORDER BY seq", [id])).rows.map(row => row.kind as string),
    close: async () => { await bound.close(); await localStore.close(); },
  };
}
async function isolatedFixture(label: string) {
  const root = await realpath(await temporaryDirectory(label));
  let baseGit!: GitRunner;
  const gitCache = new Map<string, ReturnType<GitRunner>>();
  const invalidateGitCache = () => gitCache.clear();
  const cachedRunner: GitRunner = (args, options) => {
    const key = args.join('\0');
    let hit = gitCache.get(key);
    if (!hit) { hit = baseGit(args, options); gitCache.set(key, hit); }
    return hit;
  };
  const [repo, ep] = await Promise.all([cloneFixtureRepo(root), dbEndpoint(label, cachedRunner)]);
  baseGit = gitRunnerFor(repo.checkout);
  const localReads = (options: { record?: MergePorts['record']; trial?: (input: Parameters<typeof runMergeTrial>[0]) => Promise<MergeTrialRun> } = {}) => {
    const pushes: { args: string[]; env?: NodeJS.ProcessEnv }[] = [], trials: Parameters<typeof runMergeTrial>[0][] = [];
    const run: ChildRun = async (command, args, runOptions) => {
      if (command === 'git' && args.includes('push')) pushes.push({ args, env: runOptions?.env });
      const result = await defaultChildRun(command, args, runOptions);
      if (command === 'git' && (args.includes('fetch') || args.includes('push') || args.includes('commit-tree') || args.includes('update-ref'))) invalidateGitCache();
      return result;
    };
    const trial = options.trial ?? (async (given: Parameters<typeof runMergeTrial>[0]): Promise<MergeTrialRun> => { const input = { ...given, proofFiles: [...given.proofFiles, ...(await given.discoverProofFiles?.({}) ?? [])] }; trials.push(input); return { build: 'pass', tests: { passed: input.proofFiles.length, failed: [], files: input.proofFiles.length }, durationMs: 5, logTail: 'ok', files: [...input.proofFiles], proofs: Object.fromEntries([...input.proofs, ...(input.e2eProofs ?? [])].map(proof => [proof, { executed: 1, failed: 0 }])) }; });
    const fixtureConfig = masterConfigSchema.parse({ ...config, run: { mergeWriter: { deployKeyFile: join(root, 'deploy-key') } } });
    const reads = mergeWriterReads(fixtureConfig, repo.checkout, run, { base: repo.worktreeBase, record: options.record ?? ep.record, trial });
    return { reads, pushes, trials };
  };
  const localSubmittedItem = async (n: number, head: string, proofs = ['unit:app-works', 'e2e:fixture'], workspace = n, actor: Principal = worker) => {
    let w = await ep.engine.execute(admin, 'create', null, { type: 'chore', title: `Executor fixture ${n}-${randomUUID().slice(0, 8)}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs }] }, randomUUID());
    w = await ep.engine.execute(admin, 'ready', w.id, {}, randomUUID());
    const pulled = await ep.engine.pullAssignment(actor, { work: w.id }, randomUUID());
    assert.equal(pulled.assigned?.id, w.id, JSON.stringify(pulled.refused)); w = pulled.assigned!;
    await ep.engine.execute(actor, 'workspace', w.id, { epoch: 1, host: 'test', path: `/tmp/exec-${label}-${workspace}`, branch: `graphyard/gy-${workspace}-1` }, randomUUID());
    const body = completionBody(['1', '--head', head], () => head);
    assert.deepEqual(body, { epoch: 1, head });
    return ep.engine.execute(actor, 'submit', w.id, body, randomUUID());
  };
  const localCommitOn = async (ref: string, parent: string, files: Record<string, string>, message: string) => {
    const sha = await commitOn(repo.checkout, ref, parent, files, message);
    invalidateGitCache();
    return sha;
  };
  const localFastImport = async (commits: Parameters<typeof fastImportStream>[0]) => {
    await fastImport(repo.checkout, commits);
    invalidateGitCache();
  };
  return { ...repo, ...ep, cachedRunner, fixtureReads: localReads, firstParents: async () => (await gitAsync(repo.origin, 'rev-list', '--first-parent', 'main')).split('\n'), submittedItem: localSubmittedItem, commitOn: localCommitOn, fastImport: localFastImport, invalidateGitCache };
}
const request = (credential: string, path: string, body?: unknown, key?: string, method = 'POST') => api(url, credential, path, { method, body, key });
/** An item the worker claimed, registered on its branch and submitted with `complete --head`, as GY-1523 submits it. */
async function submittedItem(n: number, proofs = ['unit:app-works', 'e2e:fixture'], workspace = n) {
  let w = await engine.execute(admin, 'create', null, { type: 'chore',  title: `Executor fixture ${n}-${randomUUID().slice(0, 8)}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs }] }, randomUUID());
  w = await engine.execute(admin, 'ready', w.id, {}, randomUUID());
  const pulled = await engine.pullAssignment(worker, { work: w.id }, randomUUID());
  assert.equal(pulled.assigned?.id, w.id, JSON.stringify(pulled.refused)); w = pulled.assigned!;
  await engine.execute(worker, 'workspace', w.id, { epoch: 1, host: 'test', path: `/tmp/exec-${workspace}`, branch: `graphyard/gy-${workspace}-1` }, randomUUID());
  const body = completionBody(['1', '--head', heads[n]!], () => heads[n]!);
  assert.deepEqual(body, { epoch: 1, head: heads[n] });
  return engine.execute(worker, 'submit', w.id, body, randomUUID());
}
const document = async (id: string) => (await store.workDocument(id))!;
const ledgerKinds = async (id: string) => (await store.pool.query("SELECT kind FROM events WHERE work_id=$1 AND kind LIKE 'merge%' ORDER BY seq", [id])).rows.map(row => row.kind as string);
/** The coordinator's record port: the route, under the step's own key, as effects.ts posts it. */
const record: MergePorts['record'] = async (work, event) => {
  const answer = await request(token(coordinator), `work/${work.id}/merge-record`, event, mergeRecordKey(work, event));
  if (answer.status !== 200) throw Object.assign(new Error(`merge-record ${event.kind} refused (${answer.status}): ${JSON.stringify(answer.body)}`), { status: answer.status });
  return answer.body;
};
/** The real reads over the fixture checkout, with the trial stubbed to pass and every git call counted. */
function fixtureReads(options: { record?: MergePorts['record']; trial?: (input: Parameters<typeof runMergeTrial>[0]) => Promise<MergeTrialRun> } = {}) {
  const pushes: { args: string[]; env?: NodeJS.ProcessEnv }[] = [], trials: Parameters<typeof runMergeTrial>[0][] = [];
  const run: ChildRun = (command, args, runOptions) => { if (command === 'git' && args.includes('push')) pushes.push({ args, env: runOptions?.env }); return defaultChildRun(command, args, runOptions); };
  const trial = options.trial ?? (async (given: Parameters<typeof runMergeTrial>[0]): Promise<MergeTrialRun> => { const input = { ...given, proofFiles: [...given.proofFiles, ...(await given.discoverProofFiles?.({}) ?? [])] }; trials.push(input); return { build: 'pass', tests: { passed: input.proofFiles.length, failed: [], files: input.proofFiles.length }, durationMs: 5, logTail: 'ok', files: [...input.proofFiles], proofs: Object.fromEntries([...input.proofs, ...(input.e2eProofs ?? [])].map(proof => [proof, { executed: 1, failed: 0 }])) }; });
  const fixtureConfig = masterConfigSchema.parse({ ...config, run: { mergeWriter: { deployKeyFile: join(fixtureRoot, 'deploy-key') } } });
  const reads = mergeWriterReads(fixtureConfig, checkout, run, { base: worktreeBase, record: options.record ?? record,  trial });
  return { reads, pushes, trials };
}
const firstParents = () => git(origin, 'rev-list', '--first-parent', 'main').split('\n');

test('unit:hotfix-merges-first — a head titled "Hotfix: …" is merged before older queued heads; among hotfixes and among the rest the oldest submission goes first', () => {
  const old = submitted(1, 50), fix = submitted(2, 1, ['src/app.ts'], { title: 'Hotfix: unblock the queue' }), olderFix = submitted(3, 5, ['src/app.ts'], { title: 'hotfix: earlier one' }), plain = submitted(4, 20);
  assert.deepEqual(mergeQueue([old, fix, olderFix, plain], {}, start).queue.map(entry => entry.key), ['GY-3', 'GY-2', 'GY-1', 'GY-4']);
  assert.equal(nextToMerge([old, fix], {}, start)?.key, 'GY-2');
});

test('unit:oldest-item-first — among non-hotfix heads at the same effective priority, the head waiting longest since submission merges first, breaking equal waits by item creation time (GY-4186)', () => {
  const fresh = submitted(1, 50, ['src/app.ts'], { createdAt: iso(start - 60 * minute) }), redone = submitted(2, 1, ['src/app.ts'], { createdAt: iso(start - 300 * minute) });
  assert.deepEqual(mergeQueue([fresh, redone], {}, start).queue.map(entry => entry.key), ['GY-1', 'GY-2']);
  const fix = submitted(3, 1, ['src/app.ts'], { title: 'Hotfix: x', createdAt: iso(start - minute) });
  assert.equal(nextToMerge([fresh, redone, fix], {}, start)?.key, 'GY-3', 'a hotfix still goes first');
});

test('unit:merge-queue-priority-order — the writer trials heads in priority order (0 first), the oldest submission first among equal priorities, and a running trial is never interrupted', () => {
  const p3old = submitted(1, 55, ['src/a.ts'], { priority: 3 }), p3new = submitted(2, 50, ['src/b.ts'], { priority: 3 }), p2 = submitted(3, 40, ['src/c.ts'], { priority: 2 });
  const p0new = submitted(4, 10, ['src/d.ts'], { priority: 0 }), p0old = submitted(5, 20, ['src/e.ts'], { priority: 0 }), p1 = submitted(6, 30, ['src/f.ts'], { priority: 1 });
  const all = [p3old, p3new, p2, p0new, p0old, p1];
  const queue = mergeQueue(all, {}, start);
  assert.deepEqual(queue.queue.map(entry => entry.key), ['GY-5', 'GY-4', 'GY-6', 'GY-3', 'GY-1', 'GY-2']);
  assert.deepEqual(queue.due.map(work => work.key), ['GY-5', 'GY-4', 'GY-6', 'GY-3', 'GY-1', 'GY-2'], 'batches and parallel positions take from this order');
  assert.equal(nextToMerge(all, {}, start)?.key, 'GY-5');
  // A p3 trial already in flight (its open intent) holds the queue: a p0 head arriving waits for it, it does not displace it.
  const running = mergeQueue(all, { 'GY-1': ledgerState('GY-1', 1, 'intent') }, start);
  assert.equal(running.next, null);
  assert.equal(running.blockedBy, 'GY-1');
  assert.equal(running.queue[0]!.key, 'GY-5', 'the p0 head is next once the running trial settles');
});

describe('integration:merge-executor', { concurrency: true }, () => {
// Kick off template DB + template repo creation while the synchronous unit tests above run.
ensureTemplate();
before(() => ensureTemplate());
after(async () => { await templateAdminClient?.end(); });

describe('shared-origin', { concurrency: false }, () => {
let closeShared: (() => Promise<void>) | undefined;
before(async () => {
  const [root, localStore] = await Promise.all([
    temporaryDirectory('merge-executor').then(dir => realpath(dir)),
    cloneDatabase('merge-executor'),
  ]);
  fixtureRoot = root; store = localStore;
  const cloned = await cloneFixtureRepo(fixtureRoot);
  ({ checkout, origin, worktreeBase, baseTip } = cloned);
  // Each worker's branch commit lands in the shared object store, nothing is pushed (GY-1523).
  const branches = [[1, 'src/app.ts'], [2, 'src/other.ts'], [3, 'src/third.ts'], [4, 'src/fourth.ts'], [5, 'src/fifth.ts'], [6, 'src/sixth.ts'], [7, 'src/seventh.ts']] as const;
  await fastImport(checkout, branches.map(([n, file]) => ({ ref: `refs/heads/graphyard/gy-${n}-1`, from: baseTip, message: `change ${n}`, files: { [file]: `export const value = ${n};\n` } })));
  const shas = (await gitAsync(checkout, 'rev-parse', ...branches.map(([n]) => `refs/heads/graphyard/gy-${n}-1`))).split('\n');
  branches.forEach(([n], i) => { heads[n] = shas[i]!; });
  engine = new Engine(store, 120, repository);
  engine.gitRunner = gitRunnerFor(checkout); engine.baseBranch = 'main';
  const bound = await listen(server(engine, credentials));
  url = bound.url;
  closeShared = async () => { await bound.close(); await store.close(); };
});
after(async () => { await closeShared?.(); });
test('integration:control-plane-merge-end-to-end — a worker commit under a lease, complete --head, the executor merges in a cycle: main\'s first parent is the exact tested commit (the head itself, fast-forwarded), the item is done with that mergeSha, the ledger holds intent, pushed and reconciled in order, and the trial ran the file carrying the item\'s proof', async () => {
  const w = await submittedItem(1);
  assert.equal(w.observation?.source, 'control-plane');
  assert.deepEqual(w.gates.find(gate => gate.name === 'test')!.reasons, [trialRefusal(heads[1]!, baseTip)]);
  assert.ok(w.gates.find(gate => gate.name === 'build')!.passed, JSON.stringify(w.gates.find(gate => gate.name === 'build')));
  const { reads, pushes, trials } = fixtureReads();
  const state = emptyDaemonState(config), now = () => start;
  const effects = effectsFor({ work: async () => [await document(w.id)], now, mergeWriter: reads });
  await runCycle(config, state, effects, now);
  assert.equal(inFlightKey(state), w.key, 'the submitted head is the queue\'s one entry and is merged beside the cycle');
  await mergeWriterIdle(state);
  const recorded = await runCycle(config, state, effects, now);
  assert.equal(state.mergeWriter.inFlight, null);
  const merged = recorded.actions.find(action => action.work === w.key && action.state === 'done');
  assert.ok(merged && /^Merged GY-\d+ head/.test(merged.detail), JSON.stringify(recorded.actions.map(action => action.detail)));
  const done = await document(w.id);
  assert.equal(done.stage, 'done');
  const mergeSha = done.delivery!.mergeSha;
  assert.equal(firstParents()[0], mergeSha, 'main\'s first parent is the exact commit the trial tested');
  assert.equal(mergeSha, heads[1], 'the head\'s first-parent chain held the base tip, so main fast-forwarded to the head itself');
  assert.equal(git(origin, 'rev-parse', `${mergeSha}^1`), baseTip);
  assert.deepEqual(await ledgerKinds(w.id), ['merge.intent', 'merge-writer.intent', 'merge.trial', 'merge-writer.trial', 'merge.pushed', 'merge-writer.pushed', 'merge.reconciled', 'merge-writer.delivered']);
  assert.deepEqual(done.mergeLedger && [done.mergeLedger.state, done.mergeLedger.head, done.mergeLedger.baseTip, done.mergeLedger.mergeSha, done.mergeLedger.observedTip], ['reconciled', heads[1], baseTip, mergeSha, mergeSha]);
  assert.equal(done.delivery!.authorizationRevision, done.revision - 1);
  assert.deepEqual([done.observation?.merged, done.observation?.mergeSha], [true, mergeSha]);
  assert.equal((await store.pool.query('SELECT count(*)::int AS n FROM jobs WHERE work_id=$1', [w.id])).rows[0].n, 0, 'the jobs row is gone');
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0]!.args.slice(2), ['push', 'origin', `--force-with-lease=refs/heads/main:${baseTip}`, `${mergeSha}:refs/heads/main`]);
  assert.equal(pushes[0]!.env?.GIT_SSH_COMMAND, deployKeySshCommand(join(fixtureRoot, 'deploy-key')));
  assert.equal(pushes[0]!.env?.GRAPHYARD_TEST_PORT, undefined, 'no Mainworks variable reaches the push child');
  assert.equal(trials.length, 1);
  assert.deepEqual([trials[0]!.mergeSha, trials[0]!.changedFiles, trials[0]!.proofs, trials[0]!.proofFiles], [mergeSha, ['src/app.ts'], ['unit:app-works'], ['tests/app.test.ts']], 'the trial runs on the exact merge commit with the file carrying the item\'s proof');
  const trialRow = (await store.pool.query("SELECT payload FROM events WHERE work_id=$1 AND kind='merge.trial'", [w.id])).rows[0].payload;
  assert.deepEqual(trialRow.proofs, { 'unit:app-works': { executed: 1, failed: 0 }, 'e2e:fixture': { executed: 1, failed: 0 } });
  // Delivered, the item is out of the queue; the gates passed through the ledger.
  assert.equal(nextToMerge([done], snapshotLedger([done]), start), null);
  assert.equal(state.mergeWriter.lastMergeAt, iso(start));
});

test('integration:executor-reconcile-after-crash — killed between the push and its record, the executor leaves an intent on the ledger that blocks the queue; the next cycle reconciles it against main\'s first-parent history and delivers the item without a second push, and an intent main does not hold is re-queued', async () => {
  const w = await submittedItem(2);
  let killed = false;
  const crashing = fixtureReads({ record: async (work, event) => { if (event.kind === 'pushed' && !killed) { killed = true; throw new Error('killed between the push and the record'); } return record(work, event); } });
  await assert.rejects(mergeOne(crashing.reads, await document(w.id)), /killed between the push and the record/);
  assert.equal(crashing.pushes.length, 1, 'the push happened');
  let open = await document(w.id);
  assert.notEqual(open.stage, 'done', 'the item is not delivered: nothing recorded the push');
  assert.equal(open.mergeLedger?.state, 'intent');
  const mergeSha = open.mergeLedger!.mergeSha!;
  assert.equal(firstParents()[0], mergeSha, 'main holds the merge commit the ledger only intends');
  assert.deepEqual(await ledgerKinds(w.id), ['merge.intent', 'merge-writer.intent', 'merge.trial', 'merge-writer.trial']);
  const other = await submittedItem(3);
  const blocked = mergeQueue([open, other], snapshotLedger([open, other]), start);
  assert.deepEqual([blocked.next?.key ?? null, blocked.blockedBy], [null, open.key], 'the open intent blocks the queue');
  // The next cycle: reconciled before anything new, delivered without a second push.
  const healthy = fixtureReads();
  const state = emptyDaemonState(config), now = () => start;
  const effects = effectsFor({ work: async () => [await document(w.id), await document(other.id)], now, mergeWriter: healthy.reads });
  const settled = await runCycle(config, state, effects, now);
  assert.ok(settled.actions.some(action => /^Reconciled an open intent of GY-\d+: main holds/.test(action.detail)), JSON.stringify(settled.actions.map(action => action.detail)));
  assert.equal(state.mergeWriter.inFlight, null, 'nothing new starts in the reconciling cycle');
  const done = await document(w.id);
  assert.equal(done.stage, 'done'); assert.equal(done.delivery?.mergeSha, mergeSha);
  assert.deepEqual(await ledgerKinds(w.id), ['merge.intent', 'merge-writer.intent', 'merge.trial', 'merge-writer.trial', 'merge.pushed', 'merge-writer.pushed', 'merge.reconciled', 'merge-writer.delivered']);
  assert.equal(healthy.pushes.length, 0, 'no second push');
  assert.equal(crashing.pushes.length, 1);
  // The cycle after merges the next head onto the reconciled main.
  await runCycle(config, state, effects, now);
  assert.equal(inFlightKey(state), other.key);
  await mergeWriterIdle(state);
  await runCycle(config, state, effects, now);
  const third = await document(other.id);
  assert.equal(third.stage, 'done');
  assert.deepEqual(firstParents().slice(0, 2), [third.delivery!.mergeSha, mergeSha]);
  assert.equal(git(origin, 'rev-parse', `${third.delivery!.mergeSha}^1`), mergeSha, 'the second merge is leased on the first merge as its tip');
  assert.equal(healthy.pushes.length, 1);
  // An intent main does not hold (a crash before the push) is refused as never pushed and the head queued again.
  const w4 = await submittedItem(4);
  const fakeMerge = sha('never-pushed');
  await record(w4, { kind: 'intent', head: heads[4]!, baseTip: third.delivery!.mergeSha, mergeSha: fakeMerge, risk: 'normal', at: iso(start) });
  let w4doc = await document(w4.id);
  assert.equal(w4doc.mergeLedger?.state, 'intent');
  assert.deepEqual(w4doc.gates.find(gate => gate.name === 'test')!.reasons, [], 'the intent passes the test gate');
  assert.deepEqual(w4doc.gates.find(gate => gate.name === 'merge')!.reasons.filter(reason => reason === pushRefusal(heads[4]!)), [pushRefusal(heads[4]!)]);
  const outcomes = await reconcileIntents(healthy.reads, [w4doc], snapshotLedger([w4doc]));
  assert.deepEqual(outcomes, [{ key: w4.key, mergeSha: fakeMerge, outcome: 'requeued' }]);
  w4doc = await document(w4.id);
  assert.deepEqual([w4doc.mergeLedger?.state, w4doc.mergeLedger?.refusal?.reason], ['refused', unpushedIntentReason(fakeMerge, 'main')]);
  assert.equal(nextToMerge([w4doc], snapshotLedger([w4doc]), start)?.key, w4.key, 're-queued');
  assert.equal(trialFailedGround(w4doc), null, 'and not reworked');
  assert.deepEqual(w4doc.gates.find(gate => gate.name === 'test')!.reasons, [trialRefusal(heads[4]!, third.delivery!.mergeSha)], 'the refusal reopens the test gate');
});

test('integration:merge-record-delivers-in-one-transaction — POST /api/work/:id/merge-record is the coordinator\'s alone; intent and pushed re-fold the ledger onto the item and move its gates, and reconciled sets stage done and the delivery, settles the delivered item, deletes its jobs row and saves as merge-writer.delivered, in one transaction, replaying under its key', async () => {
  const w = await submittedItem(5);
  const body: MergeRecordEvent = { kind: 'intent', head: heads[5]!, baseTip: baseTip, mergeSha: sha('m5'), risk: 'normal', at: iso(start) };
  for (const credential of [token(admin), token(worker)]) assert.equal((await request(credential, `work/${w.id}/merge-record`, body)).status, 403);
  assert.deepEqual(await ledgerKinds(w.id), [], 'a refused identity writes nothing');
  assert.ok([400, 422].includes((await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'intent', head: 'main' })).status));
  assert.equal((await request(token(coordinator), `work/${randomUUID()}/merge-record`, body)).status, 404);
  // The real merge of head 5 onto the current tip, pushed by hand so main holds it.
  const { reads } = fixtureReads();
  const currentTip = await reads.fetch();
  const merged = await reads.merge(heads[5]!, currentTip);
  assert.ok('mergeSha' in merged);
  const mergeSha = (merged as { mergeSha: string }).mergeSha;
  const intent = await request(token(coordinator), `work/${w.id}/merge-record`, { ...body, baseTip: currentTip, mergeSha }, 'k-intent');
  assert.equal(intent.status, 200, JSON.stringify(intent.body));
  // Review by risk (GY-1525): the fixture's delta touches no sensitive path, so its review comes after the merge and the review gate already passes.
  assert.deepEqual([intent.body.recorded, intent.body.kind, intent.body.stage, intent.body.mergeLedger.state], [true, 'intent', 'acceptance', 'intent'], 'the intent still owes executed criterion proofs');
  let doc = await document(w.id);
  assert.deepEqual(doc.gates.find(gate => gate.name === 'test')!.reasons, [], 'the intent on this head and tip is the passing trial the test gate wants');
  assert.ok(doc.gates.find(gate => gate.name === 'merge')!.reasons.includes(pushRefusal(heads[5]!)));
  assert.equal((await request(token(coordinator), `work/${w.id}/merge-record`, { ...body, baseTip: currentTip, mergeSha }, 'k-intent')).status, 200, 'a retried key replays');
  assert.equal((await request(token(coordinator), `work/${w.id}/merge-record`, { ...body, baseTip: currentTip, mergeSha: sha('other') }, 'k-intent')).status, 409, 'a key reused with other input is refused');
  assert.equal((await ledgerKinds(w.id)).filter(kind => kind === 'merge.intent').length, 1);
  // The trial the flight really records between the intent and its push (GY-1528), executing both
  // proofs nobody in this plane is authorized to produce: the item's proof gaps name them here.
  doc = await document(w.id);
  assert.deepEqual(doc.proofGaps, ['unit:app-works', 'e2e:fixture'], 'no principal is authorized for the proofs, so the filed item carries the gaps');
  assert.equal((await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'trial', head: heads[5], baseTip: currentTip, mergeSha, outcome: 'verdict', build: 'pass',
    tests: { passed: 1, failed: [], files: 1 }, files: ['tests/app.test.ts'], proofs: { 'unit:app-works': { executed: 1, failed: 0 }, 'e2e:fixture': { executed: 1, failed: 0 } }, durationMs: 5, attempts: [] })).status, 200);
  assert.equal(await reads.push(mergeSha, currentTip), 'pushed');
  assert.equal(await reads.fetch(), mergeSha);
  assert.equal((await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'pushed', mergeSha, pushedAt: iso(start + minute) })).status, 200);
  doc = await document(w.id);
  assert.deepEqual([doc.mergeLedger?.state, doc.mergeLedger?.pushedAt, doc.stage], ['pushed', iso(start + minute), 'merge'], 'pushed but not reconciled, the item is not yet done');
  await store.pool.query('INSERT INTO jobs(work_id) VALUES($1) ON CONFLICT (work_id) DO NOTHING', [w.id]);
  const before = (await store.pool.query('SELECT count(*)::int AS n FROM events WHERE work_id=$1', [w.id])).rows[0].n as number;
  const reconciled = await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha, observedTip: mergeSha }, 'k-reconciled');
  assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
  assert.deepEqual([reconciled.body.stage, reconciled.body.delivery.mergeSha, reconciled.body.delivery.mergedAt], ['done', mergeSha, iso(start + minute)]);
  doc = await document(w.id);
  assert.equal(doc.stage, 'done');
  assert.deepEqual(doc.delivery, { mergedAt: iso(start + minute), mergeSha, authorizationRevision: doc.revision - 1 });
  assert.equal((await store.pool.query('SELECT count(*)::int AS n FROM jobs WHERE work_id=$1', [w.id])).rows[0].n, 0, 'the jobs row is deleted');
  const rows = (await store.pool.query('SELECT kind FROM events WHERE work_id=$1 ORDER BY seq', [w.id])).rows.map(row => row.kind as string);
  assert.deepEqual(rows.slice(before), ['merge.reconciled', deliveredReason], 'the ledger row and the delivered save are the one transaction\'s only writes');
  assert.equal(doc.mergeLedger?.state, 'reconciled');
  assert.deepEqual(mergeLedgerRefusals(doc.mergeLedger, doc.candidate!), { test: [], merge: [] }, 'the ledger now answers both control-plane gates');
  // GY-3281: the delivered save re-read the gates against the reconciled ledger, so the done item's
  // own document shows the merge gate passed with the pushed sha — not the `pushed` save's stale
  // refusal, which nothing would ever evaluate again.
  const merge = doc.gates.find(gate => gate.name === 'merge')!;
  assert.deepEqual([merge.passed, merge.reasons], [true, []], `the delivered item's gates: ${JSON.stringify(doc.gates)}`);
  assert.ok(doc.gates.every(gate => gate.passed), 'a done item shows no pending gate');
  assert.equal(doc.delivery?.mergeSha, mergeSha, 'the pushed sha is the delivery the row shows');
  assert.deepEqual(doc.proofGaps, [], 'a done item shows no proof gap');
  assert.equal((await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha, observedTip: mergeSha }, 'k-reconciled')).status, 200, 'replayed under its key');
  assert.equal((await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha, observedTip: mergeSha })).body.stage, 'done', 'a lost receipt is answered as the item stands, delivering nothing twice');
  assert.equal((await store.pool.query("SELECT count(*)::int AS n FROM events WHERE work_id=$1 AND kind='merge.reconciled'", [w.id])).rows[0].n, 1);
});

test('integration:merge-record-refuses-unheld-sha — a reconciled naming a merge commit main does not hold is refused naming the base branch, with nothing written and the item unchanged; the refusal is read from the checkout\'s refs/remotes/origin/BASE', async () => {
  const w = await submittedItem(6);
  const before = await document(w.id), events = await ledgerKinds(w.id);
  // A merge commit main holds, but for another item: the item's ledger intends nothing, so nothing delivers it (AC-4).
  const held = firstParents()[0]!;
  const unintended = await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha: held, observedTip: held });
  assert.equal(unintended.status, 409, JSON.stringify(unintended.body));
  assert.equal(unintended.body.error, unintendedShaRefusal(w.key, held, null));
  assert.equal((await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'pushed', mergeSha: held, pushedAt: iso(start) })).body.error, unintendedShaRefusal(w.key, held, null), 'a pushed record needs the intent too');
  // A record naming a head other than the submitted candidate is refused before anything is written.
  const otherHead = await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'intent', head: heads[5], baseTip: held, mergeSha: sha('m6'), risk: 'normal', at: iso(start) });
  assert.deepEqual([otherHead.status, otherHead.body.error], [409, otherHeadRefusal(w.key, heads[5]!, heads[6]!)]);
  assert.equal((await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'refused', head: heads[5], reason: 'trial failed: tests tests/app.test.ts', cause: 'trial-failed' })).status, 409);
  // The item's own intent, for a merge commit main does not hold: refused naming the base branch.
  const intent = await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'intent', head: heads[6], baseTip: held, mergeSha: heads[4], risk: 'normal', at: iso(start) });
  assert.equal(intent.status, 200, JSON.stringify(intent.body));
  const unheld = await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha: heads[4], observedTip: heads[4] });
  assert.equal(unheld.status, 409, JSON.stringify(unheld.body));
  assert.equal(unheld.body.error, unheldShaRefusal(heads[4]!, 'main'));
  assert.match(unheld.body.error, /^main does not hold/);
  // Another item's held merge commit still delivers nothing, intent or no intent: the ledger intends heads[4]'s merge, not it.
  assert.equal((await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha: held, observedTip: held })).body.error, unintendedShaRefusal(w.key, held, heads[4]!));
  const after = await document(w.id);
  // The intent passes the test gate, but executed criterion proofs are still missing: nothing delivered.
  assert.deepEqual([before.stage, after.stage, after.delivery ?? null, after.mergeLedger?.state], ['test', 'acceptance', null, 'intent'], 'nothing delivered');
  assert.deepEqual(await ledgerKinds(w.id), [...events, 'merge.intent', 'merge-writer.intent'], 'only the intent was written');
  // A commit that exists only in the object store, never on main, is refused the same way; an unknown sha too.
  assert.equal((await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha: 'a'.repeat(40), observedTip: 'a'.repeat(40) })).status, 409);
});

test('integration:executor-trial-failure-rework-no-approver — a merge.refused naming a failed trial of the current head folds onto the item, reopens its test gate and is the rework\'s ground: the rework is applied at once with no approver decision', async () => {
  const w = await submittedItem(7);
  const head = heads[7]!;
  const reason = 'trial failed: tests tests/app.test.ts';
  const refused = await request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'refused', head, reason, cause: 'trial-failed' });
  assert.equal(refused.status, 200, JSON.stringify(refused.body));
  let doc = await document(w.id);
  assert.deepEqual([doc.mergeLedger?.state, doc.mergeLedger?.head, doc.mergeLedger?.refusal], ['refused', head, { kind: 'merge', reason, cause: 'trial-failed' }]);
  assert.ok(doc.gates.find(gate => gate.name === 'test')!.reasons.includes(trialRefusal(head, doc.candidate!.baseSha)), 'the refusal stands where the trial would');
  assert.equal(trialFailedGround(doc), `the merge writer's trial of candidate ${head.slice(0, 12)} failed (${reason})`);
  assert.equal(nextToMerge([doc], snapshotLedger([doc]), start), null, 'the refused head waits for its rework, not a second trial');
  const rework = trialFailureRework(doc, head, reason);
  const applied = await request(token(admin), `work/${w.id}/rework`, { reason: rework.reason, previousWorkerStopped: true });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  doc = await document(w.id);
  assert.equal(doc.reworkRequested, true, 'the item returns to a worker');
  assert.equal(doc.lease, null);
  // A refusal for another head, or because the base moved, grounds nothing.
  assert.equal(trialFailedGround({ ...doc, candidate: { ...doc.candidate!, sha: heads[5]! } } as Work), null);
  assert.equal(trialFailedGround({ ...doc, mergeLedger: { ...doc.mergeLedger!, refusal: { kind: 'merge', reason: unmovedTipReason('main', tip) } } } as Work), null);
});

test('integration:executor-reconcile-after-crash — holds reads the whole first-parent history, never a window of it: `git rev-list --first-parent BASE ^SHA` carries no bound, the chain holds the sha when the oldest commit listed has it as first parent or the tip is the sha, and a commit merged as a second parent or unknown to the checkout is not held', async () => {
  const chain = Array.from({ length: 5 }, (_, index) => sha(`chain${index}`)), deep = sha('deep');
  const calls: string[][] = [];
  const gitDouble = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'rev-list') { assert.ok(!args.some(arg => arg.startsWith('--max-count')), 'no window'); assert.deepEqual(args, ['rev-list', '--first-parent', 'refs/remotes/origin/main', `^${args[3]!.slice(1)}`]); return args[3] === `^${deep}` ? `${chain.join('\n')}\n` : args[3] === `^${chain[0]}` ? '' : `${chain.join('\n')}\n${sha('root')}\n`; }
    if (args[0] === 'rev-parse' && args[3] === `${chain[4]}^1`) return `${deep}\n`;
    if (args[0] === 'rev-parse' && args[3] === 'refs/remotes/origin/main^{commit}') return `${chain[0]}\n`;
    if (args[0] === 'rev-parse') throw childFailure(128, '', 'fatal: Needed a single revision');
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  assert.equal(await firstParentHolds(gitDouble, 'refs/remotes/origin/main', deep), true, 'the walk ends right above the sha: held, however deep');
  assert.equal(await firstParentHolds(gitDouble, 'refs/remotes/origin/main', chain[0]!), true, 'the tip itself is held');
  assert.equal(await firstParentHolds(gitDouble, 'refs/remotes/origin/main', sha('side')), false, 'a walk that ends at the root held nothing');
  assert.equal(await firstParentHolds(async args => { if (args[0] === 'rev-list') throw childFailure(128, '', 'fatal: bad revision'); return ''; }, 'refs/remotes/origin/main', sha('unknown')), false, 'an unknown sha is not held');
  assert.ok(calls.every(args => !args.includes('--max-count=2000')));
  // Over the real reads: the merge commits delivered so far are on main's first-parent chain, the worker heads they merged are not, and nothing is bounded.
  const { reads } = fixtureReads();
  await reads.fetch();
  const parentLines = (await gitAsync(origin, 'rev-list', '--first-parent', '--parents', 'main')).split('\n').map(line => line.split(/\s+/));
  const chainOnMain = parentLines.map(parts => parts[0]!);
  assert.ok(chainOnMain.length > 3, 'merges have landed by now');
  const secondParents = parentLines.flatMap(parts => parts.slice(2));
  assert.ok(secondParents.length >= 2, 'the merged heads are second parents');
  await Promise.all([
    ...chainOnMain.map(async first => assert.equal(await reads.holds(first), true, `${first.slice(0, 12)} is on main's first-parent chain`)),
    ...secondParents.map(async head => assert.equal(await reads.holds(head), false, `${head.slice(0, 12)} is only a second parent`)),
    reads.holds('b'.repeat(40)).then(held => assert.equal(held, false)),
  ]);
});
});

test('unit:superseded-intent-settles — an item resubmitted with a new head while its intent on the old head is open settles through the real merge-record route: the next cycle records the old intent refused, the queue unblocks, another head merges, and the new head is trialled; a superseded intent the base holds settles refused without delivering; a 409 is adopted at once, not replayed', async () => {
  const fx = await isolatedFixture('superseded-intent');
  const document = fx.document;
  try {
    const branchHead = (n: number, file: string) =>
      fx.commitOn(`refs/heads/graphyard/gy-${n}-1`, fx.baseTip, { [file]: `export const value${n} = ${n};\n` }, `change ${n}`);
    /** A submission on a fresh branch, mirroring submittedItem. */
    const submitBranchHead = async (n: number, head: string) => {
      const actor: Principal = { id: `implementer-superseded-${n}`, role: 'worker' };
      let item = await fx.engine.execute(admin, 'create', null, { type: 'chore', title: `Superseded fixture ${n}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['unit:app-works', 'e2e:fixture'] }] }, randomUUID());
      item = await fx.engine.execute(admin, 'ready', item.id, {}, randomUUID());
      const pulled = await fx.engine.pullAssignment(actor, { work: item.id }, randomUUID());
      assert.ok(pulled.assigned, JSON.stringify(pulled.refused)); item = pulled.assigned!;
      await fx.engine.execute(actor, 'workspace', item.id, { epoch: 1, host: 'test', path: `/tmp/exec-sup-${n}`, branch: `graphyard/gy-${n}-1` }, randomUUID());
      return fx.engine.execute(actor, 'submit', item.id, { epoch: 1, head }, randomUUID());
    };
    /** A genuine resubmission: rework, a new claim, a fresh commit on the branch, submit. */
    const resubmit = async (item: Work, n: number) => {
      const actor: Principal = { id: `implementer-superseded-${n}`, role: 'worker' };
      await fx.engine.execute(admin, 'rework', item.id, { reason: `${item.key} tries a new head`, previousWorkerStopped: true }, randomUUID());
      const pulled = await fx.engine.pullAssignment(actor, { work: item.id }, randomUUID());
      assert.ok(pulled.assigned, `rework of ${item.key} is claimable again: ${JSON.stringify(pulled.refused)}`);
      const epoch = pulled.assigned!.lease!.epoch;
      await fx.engine.execute(actor, 'workspace', item.id, { epoch, host: 'test', path: `/tmp/exec-resub-${n}`, branch: `graphyard/gy-${n}-1` }, randomUUID());
      const head = await fx.commitOn(`refs/heads/graphyard/gy-${n}-1`, item.candidate!.sha, { [`src/resub-${n}.ts`]: `export const resub${n} = ${epoch};\n` }, `resubmission of GY-${n}`);
      return fx.engine.execute(actor, 'submit', item.id, { epoch, head }, randomUUID());
    };
    // The other item is filed first, so it leads the queue once the block lifts.
    const head8 = await branchHead(8, 'src/eight.ts');
    const other = await submitBranchHead(8, head8);
    const head9 = await branchHead(9, 'src/nine.ts');
    const w = await submitBranchHead(9, head9);
    const { reads, trials } = fx.fixtureReads();
    // AC-1: an open intent on the old head while the item already has a new one.
    const tipA = await reads.fetch();
    const mergedA = await reads.merge(head9, tipA);
    assert.ok('mergeSha' in mergedA);
    const mergeA = (mergedA as { mergeSha: string }).mergeSha;
    await fx.record(w, { kind: 'intent', head: head9, baseTip: tipA, mergeSha: mergeA, risk: 'normal', at: iso(start) });
    const resubmitted = await resubmit(w, 9);
    const newHead = resubmitted.candidate!.sha;
    assert.notEqual(newHead, head9);
    let docA = await document(w.id);
    assert.equal(docA.mergeLedger?.state, 'intent', 'the old intent is still open');
    assert.deepEqual(mergeQueue([docA, await document(other.id)], snapshotLedger([docA, await document(other.id)]), start).blockedBy, docA.key, 'the open intent blocks the queue');
    // The next cycle records the old intent refused through the real route.
    const settled = await reconcileIntents(reads, [docA, await document(other.id)], snapshotLedger([docA, await document(other.id)]));
    assert.deepEqual(settled, [{ key: w.key, mergeSha: mergeA, outcome: 'requeued' }]);
    docA = await document(w.id);
    assert.deepEqual([docA.mergeLedger?.state, docA.mergeLedger?.head], ['refused', head9]);
    assert.equal(docA.mergeLedger?.refusal?.reason, supersededIntentReason(w.key, head9, newHead));
    assert.equal(docA.stage === 'done', false, 'refusing the old head delivers nothing');
    // The queue is no longer blocked: the older head merges, then the new head is trialled.
    const after = mergeQueue([docA, await document(other.id)], snapshotLedger([docA, await document(other.id)]), start);
    assert.deepEqual([after.blockedBy, after.next?.key], [null, other.key]);
    const mergedOther = await mergeOne(reads, await document(other.id));
    assert.equal(mergedOther.outcome, 'merged', "another item's head merges once the block lifts");
    const mergedNew = await mergeOne(reads, await document(w.id));
    assert.equal(mergedNew.outcome, 'merged');
    assert.ok(trials.some(input => input.mergeSha === (mergedNew as { mergeSha: string }).mergeSha && input.mergeSha !== mergeA), 'the new head was trialled on its own merge commit');
    const doneA = await document(w.id);
    assert.deepEqual([doneA.stage, doneA.delivery?.mergeSha], ['done', (mergedNew as { mergeSha: string }).mergeSha]);
    // AC-2: a superseded intent whose merge commit the base holds settles refused, never delivered.
    const head10 = await branchHead(10, 'src/ten.ts');
    const wC = await submitBranchHead(10, head10);
    const tipC = await reads.fetch();
    const mergedC = await reads.merge(head10, tipC);
    assert.ok('mergeSha' in mergedC);
    const mergeC = (mergedC as { mergeSha: string }).mergeSha;
    await fx.record(wC, { kind: 'intent', head: head10, baseTip: tipC, mergeSha: mergeC, risk: 'normal', at: iso(start) });
    await fx.record(wC, { kind: 'trial', head: head10, baseTip: tipC, mergeSha: mergeC, outcome: 'verdict', build: 'pass', tests: { passed: 2, failed: [], files: 1 }, files: ['tests/app.test.ts'], proofs: { 'unit:app-works': { executed: 1, failed: 0 }, 'e2e:fixture': { executed: 1, failed: 0 } }, durationMs: 5, attempts: [] });
    assert.equal(await reads.push(mergeC, tipC), 'pushed');
    await fx.record(wC, { kind: 'pushed', mergeSha: mergeC, pushedAt: iso(start) });
    const resubmittedC = await resubmit(wC, 10);
    assert.ok((await fx.firstParents()).includes(mergeC), 'the base holds the superseded merge commit');
    const settledC = await reconcileIntents(reads, [await document(wC.id)], snapshotLedger([await document(wC.id)]));
    assert.deepEqual(settledC, [{ key: wC.key, mergeSha: mergeC, outcome: 'requeued' }]);
    const docC = await document(wC.id);
    assert.deepEqual([docC.mergeLedger?.state, docC.delivery ?? null], ['refused', null], 'settled without marking the newer head delivered');
    assert.notEqual(docC.stage, 'done');
    assert.equal(docC.mergeLedger?.refusal?.reason, supersededIntentReason(wC.key, head10, resubmittedC.candidate!.sha));
    assert.equal(mergeQueue([docC], snapshotLedger([docC]), start).blockedBy, null, 'the queue is unblocked');
    // A 409 on a merge record is adopted at once, not replayed: the loop's mutation path reports it
    // as a bare Error with only confirmedRefusal, no numeric status (cli/master/session.ts).
    const state = emptyDaemonState(config);
    state.mergeWriter.unconfirmed = [{ key: docC.key, id: wC.id, attempt: 'a9', write: 0,
      event: { kind: 'refused', head: head10, reason: 'a stale write of the superseded head' }, sentAt: iso(start), replays: 0, lastError: 'socket hang up' }];
    let sends = 0;
    const productionShapedRecord: MergePorts['record'] = async (item, event) => {
      sends++;
      const answer = await fx.request(token(coordinator), `work/${item.id}/merge-record`, event, mergeRecordKey(item, event));
      if (answer.status !== 200) throw Object.assign(new Error(JSON.stringify(answer.body)), { confirmedRefusal: true });
      return answer.body;
    };
    const performed: { detail: string }[] = [];
    const replayed = await replayUnconfirmed({ state, now: () => start, snapshot: { work: [await document(wC.id)] }, performed } as unknown as Parameters<typeof replayUnconfirmed>[0], productionShapedRecord);
    assert.equal(replayed, true);
    assert.equal(sends, 1, 'the refused write is sent once, never replayed');
    assert.equal(state.mergeWriter.unconfirmed, undefined, 'a 409 answer leaves nothing owed');
    assert.ok(performed.some(action => /was refused/.test(action.detail) && /never sent again/.test(action.detail)), JSON.stringify(performed.map(action => action.detail)));
  } finally { await fx.close(); }
});

for (const advanceBase of [false, true])
test(`${advanceBase ? 'integration:refused-intent-base-advance' : 'integration:refused-intent-push-recovery'} — restart delivers the original proven push${advanceBase ? ' after later main and its observation advance' : ''}`, async () => {
  const n = advanceBase ? 41 : 11;
  const fx = await isolatedFixture(advanceBase ? 'recovery-advance' : 'recovery-push');
  const extraShardsPromise = Promise.all([
    dbEndpoint(advanceBase ? 'recovery-advance-b' : 'recovery-push-b', fx.cachedRunner),
    ...(advanceBase ? [dbEndpoint('recovery-advance-c', fx.cachedRunner)] : []),
  ]);
  const { document, ledgerKinds, store } = fx;
  try {
    const refreshOn = async (ep: Awaited<ReturnType<typeof dbEndpoint>>, id: string) => {
      const current = await ep.document(id);
      const observation = await ep.engine.observeControlPlaneCandidate(current);
      assert.ok(observation);
      return ep.engine.observe(id, current.revision, observation);
    };
    const approveOn = async (ep: Awaited<ReturnType<typeof dbEndpoint>>, work: Work | string) => {
      const current = typeof work === 'string' ? await ep.document(work) : work;
      return ep.engine.observe(current.id, current.revision, { ...current.observation!, reviews: [
        { id: 101, reviewer: 'independent-reviewer', sha: current.candidate!.sha, state: 'APPROVED', source: 'control-plane' },
      ] });
    };
    const boundCase = { kind: 'command' as const, name: 'bound recovery fixture', run: 'node --test tests/recovery.test.ts', timeoutSeconds: 30 };
    const ref = `refs/heads/graphyard/gy-${n}-1`;
    const sideNumber = n + 20, sideRef = `refs/heads/graphyard/gy-${sideNumber}-1`;
    await fx.fastImport([
      { ref, mark: 1, from: fx.baseTip, message: 'recovery proof', files: { 'tests/recovery.test.ts': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('integration:recovery-fixture', () => assert.equal(2 + 2, 4));\n" } },
      ...(advanceBase ? [{ ref, mark: 2, from: ':1', message: 'sensitive repair', files: { 'src/store/recovery.ts': 'export const repaired = true;\n' } }] : []),
      { ref, from: advanceBase ? ':2' : ':1', message: 'bound case', files: { 'e2e/cases/fixture.json': JSON.stringify({ id: 'fixture', title: 'Fixture', target: 'any', required: false, steps: [boundCase] }) } },
      { ref: sideRef, from: fx.baseTip, message: 'side parent', files: { [`src/side-parent-${n}.ts`]: 'export const side = true;\n' } },
    ]);
    const [headN, sideSha] = (await gitAsync(fx.checkout, 'rev-parse', ref, sideRef)).split('\n') as [string, string];
    const variants = ['failed-build', 'failed-tests', 'latest-failed', 'latest-timeout', 'trial-refusal', 'unheld', 'second-parent', 'wrong-merge', 'wrong-base', 'wrong-head', 'missing-proof', 'policy', 'review', 'superseded', ...(advanceBase ? ['original-binding-base', 'approval-superseded', 'changes-requested', 'rework'] as const : [])] as const;
    const [filed] = await Promise.all([
      fx.submittedItem(n, headN, ['integration:recovery-fixture', 'e2e:fixture'], n, { id: `implementer-rec-${n}`, role: 'worker' }),
      gitStdin(fx.checkout, ['update-ref', '--stdin'], variants.map((_, index) => `create refs/heads/graphyard/gy-${n + index + 1}-1 ${headN}\n`).join('')),
    ]);
    if (advanceBase) await approveOn(fx, filed.id);
    let begin!: () => void, release!: () => void;
    const began = new Promise<void>(resolve => { begin = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const measured = fx.fixtureReads({
      record: async (w, event) => { if (event.kind === 'pushed') throw new Error('interrupted final record'); return fx.record(w, event); },
      trial: async input => {
        begin();
        const trialStarted = Date.now();
        const scratch = await temporaryDirectory('refused-recovery-trial');
        const tree = join(scratch, 'tree');
        await gitAsync(fx.checkout, 'worktree', 'add', '--detach', '-q', tree, input.mergeSha);
        try {
          const [tap, , result] = await Promise.all([
            defaultChildRun('node', ['--test', '--test-reporter=tap', 'tests/app.test.ts', 'tests/recovery.test.ts'], { cwd: tree, env: isolatedTestEnvironment() }).then(String),
            defaultChildRun('node', ['--check', 'src/app.ts'], { cwd: tree }),
            readFile(join(tree, 'e2e/cases/fixture.json'), 'utf8').then(text =>
              runCommandStep(JSON.parse(text).steps[0], { url: 'http://127.0.0.1:9', root: tree, env: { PATH: `${dirname(process.execPath)}:${process.env.PATH!}` }, secrets: {}, run: runProcess, artifacts: scratch, session: 'recovery' })),
          ]);
          assert.equal(result.record.outcome, 'pass', JSON.stringify(result));
          const { executed, failed } = countProofCases(tap, 'integration:recovery-fixture');
          assert.ok(executed > 0 && failed === 0);
          await waiting;
          return { build: 'pass', tests: { passed: 2, failed: [], files: 2 }, files: ['tests/app.test.ts', 'tests/recovery.test.ts'], durationMs: Date.now() - trialStarted, logTail: tap,
            proofs: { 'integration:recovery-fixture': { executed, failed }, 'e2e:fixture': { executed: 1, failed: 0 } },
            e2e: [{ proof: 'e2e:fixture', case: 'fixture', executed: 1, failed: 0 }] };
        } finally { await gitAsync(fx.checkout, 'worktree', 'remove', '--force', tree); }
      },
    });
    const running = mergeOne(measured.reads, await document(filed.id));
    const stopped = assert.rejects(running, /interrupted final record/);
    await began;
    const original = await document(filed.id);
    const originalBase = original.mergeLedger!.baseTip!;
    const mergeSha = original.mergeLedger!.mergeSha!;
    const stale = fx.fixtureReads();
    await reconcileIntents(stale.reads, [original], snapshotLedger([original]));
    assert.equal((await document(filed.id)).mergeLedger?.state, 'refused', 'old loop falsely refuses while the real trial runs');
    release(); await stopped;
    const refused = await document(filed.id);
    assert.ok((await fx.firstParents()).includes(mergeSha), 'the actual push succeeded');
    assert.equal(refused.mergeLedger?.state, 'refused');
    const trialsBefore = (await store.pool.query("SELECT payload FROM events WHERE work_id=$1 AND kind='merge.trial' ORDER BY seq", [filed.id])).rows;
    const evidenceBefore = refused.evidence;
    const healthy = fx.fixtureReads();
    let observedBase = refused.candidate!.baseSha;
    if (advanceBase) {
      // Minimal sanitized facts from the actual flight: only the observed base moves.
      const later = await fx.commitOn('refs/heads/later-main', mergeSha, { 'src/later-main.ts': 'export const later = true;\n' }, 'unrelated later main');
      assert.equal(await healthy.reads.push(later, mergeSha), 'pushed');
      await healthy.reads.fetch();
      healthy.pushes.length = 0;
      const refreshed = await refreshOn(fx, filed.id);
      observedBase = later;
      assert.equal(refreshed.candidate!.baseSha, later);
      assert.notEqual(refreshed.candidate!.baseSha, original.candidate!.baseSha);
      assert.deepEqual(refreshed.observation!.reviews, original.observation!.reviews);
      assert.deepEqual(refreshed.mergeLedger, refused.mergeLedger);
      assert.deepEqual(refreshed.evidence, evidenceBefore);
    }
    const state = emptyDaemonState(config), now = () => start;
    const effects = effectsFor({ work: async () => [await document(filed.id)], now, mergeWriter: healthy.reads });
    await runCycle(config, state, effects, now);
    const done = await document(filed.id);
    assert.deepEqual([done.stage, done.delivery?.mergeSha, done.mergeLedger?.baseTip], ['done', mergeSha, originalBase]);
    assert.equal(done.candidate!.baseSha, observedBase, 'recovery preserves the current observation binding');
    assert.deepEqual(done.mergeLedger?.trial, refused.mergeLedger?.trial);
    assert.deepEqual(done.evidence, evidenceBefore);
    assert.deepEqual((await store.pool.query("SELECT payload FROM events WHERE work_id=$1 AND kind='merge.trial' ORDER BY seq", [filed.id])).rows, trialsBefore);
    await runCycle(config, state, effects, now);
    assert.equal((await ledgerKinds(filed.id)).filter(kind => kind === 'merge-writer.delivered').length, 1);
    assert.deepEqual([healthy.trials.length, healthy.pushes.length, measured.pushes.length], [0, 0, 1]);
    // The same real, measured flight supplies adversarial records; none may deliver a held
    // commit just because it is on main. Every mutation still goes through the typed route.
    const actualTrial = trialsBefore[0]!.payload;
    // A real second-parent ancestor satisfies ordinary reconciliation, but cannot
    // establish that a refused flight landed on main's first-parent chain.
    const mainTip = await gitAsync(fx.checkout, 'rev-parse', 'refs/remotes/origin/main');
    const tree = (await gitAsync(fx.checkout, 'merge-tree', '--write-tree', mainTip, sideSha)).split('\n')[0]!;
    const containing = await gitAsync(fx.checkout, 'commit-tree', tree, '-p', mainTip, '-p', sideSha, '-m', 'include side parent');
    assert.equal(await healthy.reads.push(containing, mainTip), 'pushed');
    await healthy.reads.fetch();
    const [holdsSide, isAncestor] = await Promise.all([
      healthy.reads.holds(sideSha),
      gitAsync(fx.checkout, 'merge-base', '--is-ancestor', sideSha, containing),
    ]);
    assert.equal(holdsSide, false);
    assert.equal(isAncestor, '');
    const nextNumber = n + 19;
    const nextHead = await fx.commitOn(`refs/heads/graphyard/gy-${nextNumber}-1`, containing, { [`src/after-recovery-${n}.ts`]: 'export const next = true;\n' }, 'unrelated queued change');
    const runOrdinary = async (ep: Awaited<ReturnType<typeof dbEndpoint>>) => {
      const actor: Principal = { id: `implementer-side-${n}`, role: 'worker' };
      let ordinary = await ep.engine.execute(admin, 'create', null, { type: 'chore', title: `Executor fixture ${sideNumber}-${randomUUID().slice(0, 8)}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['unit:app-works', 'e2e:fixture'] }] }, randomUUID());
      ordinary = await ep.engine.execute(admin, 'ready', ordinary.id, {}, randomUUID());
      const pulled = await ep.engine.pullAssignment(actor, { work: ordinary.id }, randomUUID());
      assert.equal(pulled.assigned?.id, ordinary.id, JSON.stringify(pulled.refused)); ordinary = pulled.assigned!;
      await ep.engine.execute(actor, 'workspace', ordinary.id, { epoch: 1, host: 'test', path: `/tmp/exec-side-${n}`, branch: `graphyard/gy-${sideNumber}-1` }, randomUUID());
      ordinary = await ep.engine.execute(actor, 'submit', ordinary.id, { epoch: 1, head: sideSha }, randomUUID());
      const ordinaryRecord = (event: MergeRecordEvent) => ep.record({ ...ordinary, mergeAttempt: { id: randomUUID(), write: 0 } }, event);
      await ordinaryRecord({ kind: 'intent', head: sideSha, baseTip: originalBase, mergeSha: sideSha, risk: 'normal', at: iso(start) });
      await approveOn(ep, ordinary.id);
      await ordinaryRecord({ kind: 'trial', head: sideSha, baseTip: originalBase, mergeSha: sideSha, outcome: 'verdict', build: 'pass', tests: { passed: 2, failed: [], files: 1 }, files: ['tests/app.test.ts'], proofs: { 'unit:app-works': { executed: 1, failed: 0 }, 'e2e:fixture': { executed: 1, failed: 0 } }, durationMs: 5, attempts: [] });
      await ordinaryRecord({ kind: 'pushed', mergeSha: sideSha, pushedAt: iso(start) });
      await ordinaryRecord({ kind: 'reconciled', mergeSha: sideSha, observedTip: containing });
      assert.equal((await ep.document(ordinary.id)).stage, 'done');
    };
    let policyHeld: { w: Work; held: Work } | undefined;
    let next!: Work;
    const runVariant = async (ep: Awaited<ReturnType<typeof dbEndpoint>>, index: number, variant: (typeof variants)[number]) => {
      // Independent items retain the measured head but reserve distinct workspaces.
      const workspace = n + index + 1;
      const actor: Principal = { id: `implementer-var-${n}-${workspace}`, role: 'worker' };
      let w = await ep.engine.execute(admin, 'create', null, { type: 'chore', title: `Executor fixture ${n}-${randomUUID().slice(0, 8)}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['integration:recovery-fixture', 'e2e:fixture'] }] }, randomUUID());
      w = await ep.engine.execute(admin, 'ready', w.id, {}, randomUUID());
      w = await ep.engine.execute(actor, 'claim', w.id, {}, randomUUID());
      await ep.engine.execute(actor, 'workspace', w.id, { epoch: 1, host: 'test', path: `/tmp/exec-var-${n}-${workspace}`, branch: `graphyard/gy-${workspace}-1` }, randomUUID());
      w = await ep.engine.execute(actor, 'submit', w.id, { epoch: 1, head: headN }, randomUUID());
      if (advanceBase) await approveOn(ep, w);
      const send = (event: MergeRecordEvent) => ep.record({ ...w, mergeAttempt: { id: randomUUID(), write: 0 } }, event);
      const intended = variant === 'unheld' ? sha('unheld-recovery') : variant === 'second-parent' ? sideSha : mergeSha;
      await send({ kind: 'intent', head: headN, baseTip: originalBase, mergeSha: intended, risk: 'normal', at: iso(start) });
      await send({ kind: 'refused', head: headN, reason: unpushedIntentReason(intended, 'main'), cause: 'stale' });
      if (variant === 'original-binding-base') {
        const current = await ep.document(w.id);
        await ep.engine.observe(w.id, current.revision, { ...current.observation!,
          candidate: { ...current.candidate!, baseSha: originalBase } });
      }
      const trial = structuredClone(actualTrial);
      if (variant === 'failed-build') trial.build = 'fail';
      if (variant === 'failed-tests') trial.tests.failed = ['tests/unrelated.test.ts'];
      if (variant === 'wrong-base') trial.baseTip = sha('wrong-base');
      if (variant === 'wrong-merge') trial.mergeSha = sha('wrong-merge');
      if (variant === 'missing-proof') delete trial.proofs['integration:recovery-fixture'];
      if (variant === 'unheld' || variant === 'second-parent') trial.mergeSha = intended;
      if (variant === 'wrong-head') {
        trial.head = sha('wrong-head');
        assert.equal((await ep.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'trial', ...trial })).status, 409);
      } else await send({ kind: 'trial', ...trial });
      if (variant === 'latest-failed') await send({ kind: 'trial', ...actualTrial, tests: { ...actualTrial.tests, failed: ['tests/unrelated.test.ts'] } });
      if (variant === 'latest-timeout') {
        // Use the production phase names, so a final no-verdict supersedes the older pass.
        const durations = Object.fromEntries(trialPhases.map(phase => [phase, 0])) as TrialPhaseDurations;
        await send({ kind: 'trial', head: headN, baseTip: originalBase, mergeSha, outcome: 'timeout', phase: 'tests', reason: 'timed out', durationMs: 0,
          phases: durations, attempts: [{ outcome: 'timeout', phase: 'tests', reason: 'timed out', phases: durations }] });
      }
      if (variant === 'trial-refusal') await send({ kind: 'refused', head: headN, reason: 'trial failed: tests tests/recovery.test.ts', cause: 'trial-failed' });
      if (variant === 'policy') {
        const current = await ep.document(w.id);
        await ep.engine.execute(admin, 'requirements', w.id, {
          expectedPolicyRevision: current.policyRevision, reason: 'revised requirements', owner: current.owner,
          criteria: current.criteria, dependencies: current.dependencies, exclusiveResources: current.exclusiveResources ?? [], producerProofs: current.producerProofs,
        }, randomUUID());
      }
      if (advanceBase) await refreshOn(ep, w.id);
      if (variant === 'approval-superseded' || variant === 'changes-requested') {
        const current = await ep.document(w.id);
        await ep.engine.observe(w.id, current.revision, { ...current.observation!, reviews: [
          ...(variant === 'changes-requested' ? current.observation!.reviews : []),
          { id: 102, reviewer: 'replacement-reviewer', sha: current.candidate!.sha,
            state: variant === 'changes-requested' ? 'CHANGES_REQUESTED' : 'APPROVED', source: 'control-plane' },
        ] });
      }
      if (variant === 'review' || variant === 'superseded' || variant === 'rework') {
        // Model changed review/candidate facts under the same locking and save path. An HTTP
        // caller has no arbitrary state endpoint; this fixture only changes the rejection input.
        await ep.store.transaction(async (db, now) => {
          const changed = (await lockedWork(db, [w.id])).find(entry => entry.id === w.id)!;
          if (variant === 'superseded') changed.candidate = { ...changed.candidate!, sha: sha('superseded') };
          else if (variant === 'rework') changed.reworkRequested = true;
          else changed.observation = { ...changed.observation!, scopeFiles: undefined, landing: undefined, files: ['src/store/schema.ts'], reviews: [] };
          ep.engine.evaluate(changed, [changed], now);
          await save(db, changed, admin.id, 'fixture.binding-changed', now);
        });
      }
      await Promise.all(([{ kind: 'pushed', mergeSha: intended, pushedAt: iso(start) }, { kind: 'reconciled', mergeSha: intended, observedTip: mergeSha }] as const).map(async event => {
        const rejected = await ep.request(token(coordinator), `work/${w.id}/merge-record`, event);
        assert.equal(rejected.status, 409, `${variant}: ${JSON.stringify(rejected.body)}`);
      }));
      const held = await ep.document(w.id);
      assert.notEqual(held.stage, 'done', variant);
      assert.equal(held.delivery ?? null, null, variant);
      assert.equal(held.mergeLedger?.state, 'refused', variant);
      if (variant === 'policy') policyHeld = { w, held };
    };
    const shards = [fx, ...(await extraShardsPromise)];
    const policyIndex = variants.indexOf('policy');
    const otherVariants = variants.map((variant, index) => [index, variant] as const).filter(([, variant]) => variant !== 'policy');
    const buckets: (readonly [number, (typeof variants)[number]])[][] = shards.map(() => []);
    buckets[0]!.push([policyIndex, 'policy']);
    otherVariants.forEach((entry, i) => buckets[(i + 1) % shards.length]!.push(entry));
    await Promise.all(shards.map(async (ep, shardIndex) => {
      if (shardIndex === 0) next = await fx.submittedItem(nextNumber, nextHead, ['unit:app-works', 'e2e:fixture'], nextNumber, { id: `implementer-next-${n}`, role: 'worker' });
      if (shardIndex === shards.length - 1) await runOrdinary(ep);
      for (const [index, variant] of buckets[shardIndex]!) await runVariant(ep, index, variant);
    }));
    // Canonical restart: an actual route 409 for the on-main recovery must leave
    // its original flight held while a second, eligible head still lands.
    const { w, held } = policyHeld!;
    const eventsBefore = await fx.ledgerKinds(w.id);
    const restartHealthy = fx.fixtureReads(), cycleState = emptyDaemonState(config);
    const restartEffects = effectsFor({ work: async () => [await fx.document(w.id), await fx.document(next.id)], now: () => start, mergeWriter: restartHealthy.reads });
    const restarted = await runCycle(config, cycleState, restartEffects, () => start);
    assert.ok(restarted.actions.some(action => action.work === w.key && action.state === 'failed' && /remains held/.test(action.detail)));
    assert.equal(inFlightKey(cycleState), next.key);
    await mergeWriterIdle(cycleState);
    await runCycle(config, cycleState, restartEffects, () => start);
    assert.equal((await fx.document(next.id)).stage, 'done');
    assert.equal((await fx.firstParents())[0], (await fx.document(next.id)).delivery?.mergeSha);
    // Restart again to show the held source cannot be retrialled against itself.
    await runCycle(config, emptyDaemonState(config), restartEffects, () => start);
    assert.deepEqual([restartHealthy.trials.length, restartHealthy.pushes.length], [1, 1]);
    assert.equal(restartHealthy.trials[0]!.mergeSha, (await fx.document(next.id)).delivery?.mergeSha);
    assert.deepEqual(await fx.ledgerKinds(w.id), eventsBefore);
    const stillHeld = await fx.document(w.id);
    assert.deepEqual(stillHeld.mergeLedger, held.mergeLedger);
    assert.deepEqual(stillHeld.evidence, held.evidence);
    assert.equal(stillHeld.delivery ?? null, null);
  } finally {
    await Promise.all([fx.close(), extraShardsPromise.then(list => Promise.all(list.map(ep => ep.close())), () => {})]);
  }
});
});
