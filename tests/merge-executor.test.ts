import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listen } from './helpers/http-server.js';
import { server } from '../src/server.js';
import { daemonStateSchema, emptyDaemonState } from '../src/daemon/state.js';
import { daemonSummary } from '../src/daemon/run.js';
import { runCycle } from '../src/daemon/cycle.js';
import { type DaemonEffects, daemonEffects } from '../src/daemon/effects.js';
import { mergeRecordKey, mergeWriterIdle, mergeWriterReads, mergeWriterReworkKey, mergeWriterSummary, replayUnconfirmed, snapshotLedger, trialFailureRework } from '../src/daemon/cycle-merge-writer.js';
import { emptyMergeWriterState, mergeWriterStateSchema } from '../src/daemon/merge-writer-state.js';
import { attributeFailures, baseFailureReason, countProofCases, criterionProofs, deployKeySshCommand, firstFailingAssertion, crashedProcessLine, firstParentHolds, mergeOne, mergeQueue, nextToMerge, parseBaseFailureReason, proofTestFiles, pushArgs, pushEnvironment, pushInheritedVariables, reconcileIntents, runMergeTrial, staleLeaseRejection, supersededIntentReason, trialFailureReason, unmovedTipReason, unpushedIntentReason, type MergePorts, type MergeRecordEvent, type MergeTrialRun } from '../src/merge-writer/executor.js';
import { defaultDeployKeyFile, defaultMergeWriterParallel, mergeWriterSettings, mergeWriterSettingsSchema } from '../src/master/merge-writer-settings.js';
import { deliveredReason, otherHeadRefusal, unheldShaRefusal, unintendedShaRefusal } from '../src/server/merge-record.js';
import { trialFailedGround } from '../src/model/rework-ground.js';
import type { MergeLedgerState } from '../src/model/merge-ledger.js';
import { loopConfig, loopConfigWithToken } from './helpers/loop-fixture.js';
import { mergePortsFixture } from './helpers/merge-writer-cycle.js';
import { mergeLedgerRefusals, pushRefusal, trialRefusal, type Principal, type Work } from '../src/model.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { gitRunnerFor, type GitRunner } from '../src/merge-writer/local-observation.js';
import { completionBody } from '../src/cli/complete.js';
import { defaultChildRun, type ChildRun } from '../src/child-runner.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { workFixture } from './helpers/work-fixture.js';
import { admin, cloneDatabase, cloneFixtureRepo, closeTemplate, config, coordinator, credentials, effectsFor, ensureTemplate, fastImport, gitAsync, inFlightKey, iso, isolatedFixture, repository, sha, start, token, worker } from './helpers/merge-executor-fixture.js';

// GY-3037: the fixtures here file items, and every item owes an e2e proof; they declare the serve one needs.
import { repositoryPolicy, setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { api } from './helpers/api.js';
import { patchEnv } from './helpers/env.js';
setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
const restoreVersionEnv = patchEnv({ GRAPHYARD_VERSION: 'unreleased 000000000000' });
after(async () => { await closeTemplate(); restoreVersionEnv(); });

// GY-1524: the control-plane merge executor — one serial queue, intent before push, the trial on the
// exact merged tree, the deploy-key push leased on the tested tip, and the reconcile of what a crash left open.

const root = fileURLToPath(new URL('..', import.meta.url));
const minute = 60_000;
const tip = sha('main-tip'), newerTip = sha('newer-tip');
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
  const ports = mergePortsFixture({
    now: () => start,
    fetch: async () => { calls.push('fetch'); const tips = options.tips ?? [tip]; return tips[Math.min(fetches++, tips.length - 1)]!; },
    merge: async (head, baseTip) => { calls.push(`merge:${head.slice(0, 6)}:${baseTip.slice(0, 6)}`); return options.conflict ? { conflict: options.conflict } : { mergeSha: sha(`merge:${head}:${baseTip}`), files: ['src/app.ts'] }; },
    trial: async mergeSha => { calls.push(`trial:${mergeSha.slice(0, 6)}`); trials++; return trialRun(mergeSha); },
    push: async (mergeSha, baseTip) => { calls.push(`push:${mergeSha.slice(0, 6)}:${baseTip.slice(0, 6)}`); return pushes[Math.min(pushed++, pushes.length - 1)]!; },
    holds: async sha => { calls.push(`holds:${sha.slice(0, 6)}`); return options.holds?.(sha) ?? false; },
    record: async (target, event) => { calls.push(`record:${event.kind}`); if (options.recordFails?.(event)) throw new Error(`killed before ${event.kind} was recorded`); events.push(event); recorded.push({ key: target.key, event }); },
  });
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
  assert.equal(loopConfig({ run: { mergeWriter: { deployKeyFile: '/k' } } }).run.mergeWriter?.deployKeyFile, '/k', 'run.mergeWriter is a master.json setting');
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
  const { config: wiredConfig } = await loopConfigWithToken('merge-writer-credential', { run: { mergeWriter: { deployKeyFile: '/keys/deploy' } } }, `${'c'.repeat(48)}\n`);
  const wired = daemonEffects('/coordinator', wiredConfig, { snapshot: async () => ({ work: [], now: iso(start) }), mutate: async (path, data, key) => { posted.push({ path, data, key }); return {}; }, run: git.run, fetcher: (async () => { throw new Error('the merger is never read from the plane'); }) as typeof fetch });
  assert.ok(wired.mergeWriter, 'the loop wires the merge writer reads');
  const event: MergeRecordEvent = { kind: 'pushed', mergeSha: sha('merge1'), pushedAt: iso(start) };
  await wired.mergeWriter!.record(item({ id: 'w1', key: 'GY-1' }), event);
  assert.deepEqual(posted, [{ path: 'work/w1/merge-record', data: event, key: mergeRecordKey({ id: 'w1' }, event) }]);
  assert.equal(mergeRecordKey({ id: 'w1' }, event), `merge-record:w1:pushed:${sha('merge1')}`);
  assert.equal(mergeRecordKey({ id: 'w1' }, { kind: 'refused', head: sha('head1'), reason: 'x', cause: 'stale' }), `merge-record:w1:refused:${sha('head1')}:refused`);
  assert.equal(wired.mergeWriter!.parallel, defaultMergeWriterParallel);
});

// ——— Against a real control plane and a bare origin ———
let store: Store, engine: Engine, url: string;
let fixtureRoot: string, origin: string, checkout: string, worktreeBase: string, baseTip: string;
const heads: Record<number, string> = {};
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
let sharedInvalidateGitCache = () => {};
let sharedOriginSynced = false;
/** The real reads over the fixture checkout, with the trial stubbed to pass and every git call counted. */
function fixtureReads(options: { record?: MergePorts['record']; trial?: (input: Parameters<typeof runMergeTrial>[0]) => Promise<MergeTrialRun> } = {}) {
  const pushes: { args: string[]; env?: NodeJS.ProcessEnv }[] = [], trials: Parameters<typeof runMergeTrial>[0][] = [];
  const run: ChildRun = async (command, args, runOptions) => {
    if (command === 'git') {
      if (args.includes('get-url') && args.includes('origin')) return `${origin}\n`;
      if (args.includes('fetch') && args.includes('origin') && sharedOriginSynced) return '';
      if (args.includes('push')) pushes.push({ args, env: runOptions?.env });
    }
    const result = await defaultChildRun(command, args, runOptions);
    if (command === 'git') {
      if (args.includes('push')) { sharedOriginSynced = false; sharedInvalidateGitCache(); }
      else if (args.includes('fetch')) { sharedOriginSynced = true; sharedInvalidateGitCache(); }
      else if (args.includes('commit-tree') || args.includes('update-ref')) sharedInvalidateGitCache();
    }
    return result;
  };
  const trial = options.trial ?? (async (given: Parameters<typeof runMergeTrial>[0]): Promise<MergeTrialRun> => { const input = { ...given, proofFiles: [...given.proofFiles, ...(await given.discoverProofFiles?.({}) ?? [])] }; trials.push(input); return { build: 'pass', tests: { passed: input.proofFiles.length, failed: [], files: input.proofFiles.length }, durationMs: 5, logTail: 'ok', files: [...input.proofFiles], proofs: Object.fromEntries([...input.proofs, ...(input.e2eProofs ?? [])].map(proof => [proof, { executed: 1, failed: 0 }])) }; });
  const fixtureConfig = loopConfig({ run: { mergeWriter: { deployKeyFile: join(fixtureRoot, 'deploy-key') } } });
  const reads = mergeWriterReads(fixtureConfig, checkout, run, { base: worktreeBase, record: options.record ?? record,  trial });
  return { reads, pushes, trials };
}
const firstParents = async () => (await gitAsync(origin, 'rev-list', '--first-parent', 'main')).split('\n');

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
void ensureTemplate();
before(() => ensureTemplate());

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
  const branches = [[2, 'src/other.ts'], [3, 'src/third.ts'], [4, 'src/fourth.ts']] as const;
  await fastImport(checkout, [
    ...branches.map(([n, file]) => ({ ref: `refs/heads/graphyard/gy-${n}-1`, from: baseTip, message: `change ${n}`, files: { [file]: `export const value = ${n};\n` } })),
    { ref: 'refs/heads/main', from: baseTip, message: 'change 1', files: { 'src/prior.ts': 'export const prior = 1;\n' } },
  ]);
  const [, shasRaw] = await Promise.all([
    gitAsync(checkout, 'push', '-q', 'origin', 'main'),
    gitAsync(checkout, 'rev-parse', ...branches.map(([n]) => `refs/heads/graphyard/gy-${n}-1`)),
  ]);
  const shas = shasRaw.split('\n');
  branches.forEach(([n], i) => { heads[n] = shas[i]!; });
  const baseGit = gitRunnerFor(checkout);
  const gitCache = new Map<string, ReturnType<GitRunner>>();
  sharedInvalidateGitCache = () => gitCache.clear();
  engine = new Engine(store, 120, repository);
  engine.gitRunner = (args, options) => {
    const key = args.join('\0');
    let hit = gitCache.get(key);
    if (!hit) { hit = baseGit(args, options); gitCache.set(key, hit); }
    return hit;
  };
  engine.baseBranch = 'main';
  const bound = await listen(server(engine, credentials));
  url = bound.url;
  closeShared = async () => { await bound.close(); await store.close(); };
});
after(async () => { await closeShared?.(); });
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
  assert.equal((await firstParents())[0], mergeSha, 'main holds the merge commit the ledger only intends');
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
  assert.deepEqual((await firstParents()).slice(0, 2), [third.delivery!.mergeSha, mergeSha]);
  assert.equal(await gitAsync(origin, 'rev-parse', `${third.delivery!.mergeSha}^1`), mergeSha, 'the second merge is leased on the first merge as its tip');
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

test('integration:control-plane-merge-end-to-end — a worker commit under a lease, complete --head, the executor merges in a cycle: main\'s first parent is the exact tested commit (the head itself, fast-forwarded), the item is done with that mergeSha, the ledger holds intent, pushed and reconciled in order, and the trial ran the file carrying the item\'s proof', async () => {
  const fx = await isolatedFixture('control-plane-merge');
  try {
    const head1 = await fx.commitOn('refs/heads/graphyard/gy-1-1', fx.baseTip, { 'src/app.ts': 'export const value = 1;\n' }, 'change 1');
    const w = await fx.submittedItem(1, head1);
    assert.equal(w.observation?.source, 'control-plane');
    assert.deepEqual(w.gates.find(gate => gate.name === 'test')!.reasons, [trialRefusal(head1, fx.baseTip)]);
    assert.ok(w.gates.find(gate => gate.name === 'build')!.passed, JSON.stringify(w.gates.find(gate => gate.name === 'build')));
    const { reads, pushes, trials } = fx.fixtureReads();
    const state = emptyDaemonState(config), now = () => start;
    const effects = effectsFor({ work: async () => [await fx.document(w.id)], now, mergeWriter: reads });
    await runCycle(config, state, effects, now);
    assert.equal(inFlightKey(state), w.key, 'the submitted head is the queue\'s one entry and is merged beside the cycle');
    await mergeWriterIdle(state);
    const recorded = await runCycle(config, state, effects, now);
    assert.equal(state.mergeWriter.inFlight, null);
    const merged = recorded.actions.find(action => action.work === w.key && action.state === 'done');
    assert.ok(merged && /^Merged GY-\d+ head/.test(merged.detail), JSON.stringify(recorded.actions.map(action => action.detail)));
    const done = await fx.document(w.id);
    assert.equal(done.stage, 'done');
    const mergeSha = done.delivery!.mergeSha;
    assert.equal((await fx.firstParents())[0], mergeSha, 'main\'s first parent is the exact commit the trial tested');
    assert.equal(mergeSha, head1, 'the head\'s first-parent chain held the base tip, so main fast-forwarded to the head itself');
    assert.equal(await gitAsync(fx.origin, 'rev-parse', `${mergeSha}^1`), fx.baseTip);
    assert.deepEqual(await fx.ledgerKinds(w.id), ['merge.intent', 'merge-writer.intent', 'merge.trial', 'merge-writer.trial', 'merge.pushed', 'merge-writer.pushed', 'merge.reconciled', 'merge-writer.delivered']);
    assert.deepEqual(done.mergeLedger && [done.mergeLedger.state, done.mergeLedger.head, done.mergeLedger.baseTip, done.mergeLedger.mergeSha, done.mergeLedger.observedTip], ['reconciled', head1, fx.baseTip, mergeSha, mergeSha]);
    assert.equal(done.delivery!.authorizationRevision, done.revision - 1);
    assert.deepEqual([done.observation?.merged, done.observation?.mergeSha], [true, mergeSha]);
    assert.equal((await fx.store.pool.query('SELECT count(*)::int AS n FROM jobs WHERE work_id=$1', [w.id])).rows[0].n, 0, 'the jobs row is gone');
    assert.equal(pushes.length, 1);
    assert.deepEqual(pushes[0]!.args.slice(2), ['push', 'origin', `--force-with-lease=refs/heads/main:${fx.baseTip}`, `${mergeSha}:refs/heads/main`]);
    assert.equal(pushes[0]!.env?.GIT_SSH_COMMAND, deployKeySshCommand(join(dirname(fx.checkout), 'deploy-key')));
    assert.equal(pushes[0]!.env?.GRAPHYARD_TEST_PORT, undefined, 'no Mainworks variable reaches the push child');
    assert.equal(trials.length, 1);
    assert.deepEqual([trials[0]!.mergeSha, trials[0]!.changedFiles, trials[0]!.proofs, trials[0]!.proofFiles], [mergeSha, ['src/app.ts'], ['unit:app-works'], ['tests/app.test.ts']], 'the trial runs on the exact merge commit with the file carrying the item\'s proof');
    const trialRow = (await fx.store.pool.query("SELECT payload FROM events WHERE work_id=$1 AND kind='merge.trial'", [w.id])).rows[0].payload;
    assert.deepEqual(trialRow.proofs, { 'unit:app-works': { executed: 1, failed: 0 }, 'e2e:fixture': { executed: 1, failed: 0 } });
    // Delivered, the item is out of the queue; the gates passed through the ledger.
    assert.equal(nextToMerge([done], snapshotLedger([done]), start), null);
    assert.equal(state.mergeWriter.lastMergeAt, iso(start));
  } finally { await fx.close(); }
});

test('integration:merge-record-delivers-in-one-transaction — POST /api/work/:id/merge-record is the coordinator\'s alone; intent and pushed re-fold the ledger onto the item and move its gates, and reconciled sets stage done and the delivery, settles the delivered item, deletes its jobs row and saves as merge-writer.delivered, in one transaction, replaying under its key', async () => {
  const fx = await isolatedFixture('merge-record-delivers');
  try {
    const head5 = await fx.commitOn('refs/heads/graphyard/gy-5-1', fx.baseTip, { 'src/fifth.ts': 'export const value = 5;\n' }, 'change 5');
    const w = await fx.submittedItem(5, head5);
    const body: MergeRecordEvent = { kind: 'intent', head: head5, baseTip: fx.baseTip, mergeSha: sha('m5'), risk: 'normal', at: iso(start) };
    for (const credential of [token(admin), token(worker)]) assert.equal((await fx.request(credential, `work/${w.id}/merge-record`, body)).status, 403);
    assert.deepEqual(await fx.ledgerKinds(w.id), [], 'a refused identity writes nothing');
    assert.ok([400, 422].includes((await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'intent', head: 'main' })).status));
    assert.equal((await fx.request(token(coordinator), `work/${randomUUID()}/merge-record`, body)).status, 404);
    // The real merge of head 5 onto the current tip, pushed by hand so main holds it.
    const { reads } = fx.fixtureReads();
    const currentTip = await reads.fetch();
    const merged = await reads.merge(head5, currentTip);
    assert.ok('mergeSha' in merged);
    const mergeSha = (merged as { mergeSha: string }).mergeSha;
    const intent = await fx.request(token(coordinator), `work/${w.id}/merge-record`, { ...body, baseTip: currentTip, mergeSha }, 'k-intent');
    assert.equal(intent.status, 200, JSON.stringify(intent.body));
    // Review by risk (GY-1525): the fixture's delta touches no sensitive path, so its review comes after the merge and the review gate already passes.
    assert.deepEqual([intent.body.recorded, intent.body.kind, intent.body.stage, intent.body.mergeLedger.state], [true, 'intent', 'acceptance', 'intent'], 'the intent still owes executed criterion proofs');
    let doc = await fx.document(w.id);
    assert.deepEqual(doc.gates.find(gate => gate.name === 'test')!.reasons, [], 'the intent on this head and tip is the passing trial the test gate wants');
    assert.ok(doc.gates.find(gate => gate.name === 'merge')!.reasons.includes(pushRefusal(head5)));
    assert.equal((await fx.request(token(coordinator), `work/${w.id}/merge-record`, { ...body, baseTip: currentTip, mergeSha }, 'k-intent')).status, 200, 'a retried key replays');
    assert.equal((await fx.request(token(coordinator), `work/${w.id}/merge-record`, { ...body, baseTip: currentTip, mergeSha: sha('other') }, 'k-intent')).status, 409, 'a key reused with other input is refused');
    assert.equal((await fx.ledgerKinds(w.id)).filter(kind => kind === 'merge.intent').length, 1);
    // The trial the flight really records between the intent and its push (GY-1528), executing both
    // proofs nobody in this plane is authorized to produce: the item's proof gaps name them here.
    doc = await fx.document(w.id);
    assert.deepEqual(doc.proofGaps, ['unit:app-works', 'e2e:fixture'], 'no principal is authorized for the proofs, so the filed item carries the gaps');
    assert.equal((await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'trial', head: head5, baseTip: currentTip, mergeSha, outcome: 'verdict', build: 'pass',
      tests: { passed: 1, failed: [], files: 1 }, files: ['tests/app.test.ts'], proofs: { 'unit:app-works': { executed: 1, failed: 0 }, 'e2e:fixture': { executed: 1, failed: 0 } }, durationMs: 5, attempts: [] })).status, 200);
    assert.equal(await reads.push(mergeSha, currentTip), 'pushed');
    assert.equal(await reads.fetch(), mergeSha);
    assert.equal((await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'pushed', mergeSha, pushedAt: iso(start + minute) })).status, 200);
    doc = await fx.document(w.id);
    assert.deepEqual([doc.mergeLedger?.state, doc.mergeLedger?.pushedAt, doc.stage], ['pushed', iso(start + minute), 'merge'], 'pushed but not reconciled, the item is not yet done');
    await fx.store.pool.query('INSERT INTO jobs(work_id) VALUES($1) ON CONFLICT (work_id) DO NOTHING', [w.id]);
    const before = (await fx.store.pool.query('SELECT count(*)::int AS n FROM events WHERE work_id=$1', [w.id])).rows[0].n as number;
    const reconciled = await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha, observedTip: mergeSha }, 'k-reconciled');
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.body));
    assert.deepEqual([reconciled.body.stage, reconciled.body.delivery.mergeSha, reconciled.body.delivery.mergedAt], ['done', mergeSha, iso(start + minute)]);
    doc = await fx.document(w.id);
    assert.equal(doc.stage, 'done');
    assert.deepEqual(doc.delivery, { mergedAt: iso(start + minute), mergeSha, authorizationRevision: doc.revision - 1 });
    assert.equal((await fx.store.pool.query('SELECT count(*)::int AS n FROM jobs WHERE work_id=$1', [w.id])).rows[0].n, 0, 'the jobs row is deleted');
    const rows = (await fx.store.pool.query('SELECT kind FROM events WHERE work_id=$1 ORDER BY seq', [w.id])).rows.map(row => row.kind as string);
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
    assert.equal((await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha, observedTip: mergeSha }, 'k-reconciled')).status, 200, 'replayed under its key');
    assert.equal((await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha, observedTip: mergeSha })).body.stage, 'done', 'a lost receipt is answered as the item stands, delivering nothing twice');
    assert.equal((await fx.store.pool.query("SELECT count(*)::int AS n FROM events WHERE work_id=$1 AND kind='merge.reconciled'", [w.id])).rows[0].n, 1);
  } finally { await fx.close(); }
});

test('integration:merge-record-refuses-unheld-sha — a reconciled naming a merge commit main does not hold is refused naming the base branch, with nothing written and the item unchanged; the refusal is read from the checkout\'s refs/remotes/origin/BASE', async () => {
  const fx = await isolatedFixture('merge-record-refuses');
  try {
    await fx.fastImport([
      { ref: 'refs/heads/graphyard/gy-4-1', from: fx.baseTip, message: 'change 4', files: { 'src/fourth.ts': 'export const value = 4;\n' } },
      { ref: 'refs/heads/graphyard/gy-5-1', from: fx.baseTip, message: 'change 5', files: { 'src/fifth.ts': 'export const value = 5;\n' } },
      { ref: 'refs/heads/graphyard/gy-6-1', from: fx.baseTip, message: 'change 6', files: { 'src/sixth.ts': 'export const value = 6;\n' } },
    ]);
    const [head4, head5, head6] = (await gitAsync(fx.checkout, 'rev-parse', 'refs/heads/graphyard/gy-4-1', 'refs/heads/graphyard/gy-5-1', 'refs/heads/graphyard/gy-6-1')).split('\n') as [string, string, string];
    const w = await fx.submittedItem(6, head6);
    const before = await fx.document(w.id), events = await fx.ledgerKinds(w.id);
    // A merge commit main holds, but for another item: the item's ledger intends nothing, so nothing delivers it (AC-4).
    const held = (await fx.firstParents())[0]!;
    const unintended = await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha: held, observedTip: held });
    assert.equal(unintended.status, 409, JSON.stringify(unintended.body));
    assert.equal(unintended.body.error, unintendedShaRefusal(w.key, held, null));
    assert.equal((await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'pushed', mergeSha: held, pushedAt: iso(start) })).body.error, unintendedShaRefusal(w.key, held, null), 'a pushed record needs the intent too');
    // A record naming a head other than the submitted candidate is refused before anything is written.
    const otherHead = await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'intent', head: head5, baseTip: held, mergeSha: sha('m6'), risk: 'normal', at: iso(start) });
    assert.deepEqual([otherHead.status, otherHead.body.error], [409, otherHeadRefusal(w.key, head5, head6)]);
    assert.equal((await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'refused', head: head5, reason: 'trial failed: tests tests/app.test.ts', cause: 'trial-failed' })).status, 409);
    // The item's own intent, for a merge commit main does not hold: refused naming the base branch.
    const intent = await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'intent', head: head6, baseTip: held, mergeSha: head4, risk: 'normal', at: iso(start) });
    assert.equal(intent.status, 200, JSON.stringify(intent.body));
    const unheld = await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha: head4, observedTip: head4 });
    assert.equal(unheld.status, 409, JSON.stringify(unheld.body));
    assert.equal(unheld.body.error, unheldShaRefusal(head4, 'main'));
    assert.match(unheld.body.error, /^main does not hold/);
    // Another item's held merge commit still delivers nothing, intent or no intent: the ledger intends head4's merge, not it.
    assert.equal((await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha: held, observedTip: held })).body.error, unintendedShaRefusal(w.key, held, head4));
    const after = await fx.document(w.id);
    // The intent passes the test gate, but executed criterion proofs are still missing: nothing delivered.
    assert.deepEqual([before.stage, after.stage, after.delivery ?? null, after.mergeLedger?.state], ['test', 'acceptance', null, 'intent'], 'nothing delivered');
    assert.deepEqual(await fx.ledgerKinds(w.id), [...events, 'merge.intent', 'merge-writer.intent'], 'only the intent was written');
    // A commit that exists only in the object store, never on main, is refused the same way; an unknown sha too.
    assert.equal((await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'reconciled', mergeSha: 'a'.repeat(40), observedTip: 'a'.repeat(40) })).status, 409);
  } finally { await fx.close(); }
});

test('integration:executor-trial-failure-rework-no-approver — a merge.refused naming a failed trial of the current head folds onto the item, reopens its test gate and is the rework\'s ground: the rework is applied at once with no approver decision', async () => {
  const fx = await isolatedFixture('trial-failure-rework');
  try {
    await fx.fastImport([
      { ref: 'refs/heads/graphyard/gy-5-1', from: fx.baseTip, message: 'change 5', files: { 'src/fifth.ts': 'export const value = 5;\n' } },
      { ref: 'refs/heads/graphyard/gy-7-1', from: fx.baseTip, message: 'change 7', files: { 'src/seventh.ts': 'export const value = 7;\n' } },
    ]);
    const [head5, head7] = (await gitAsync(fx.checkout, 'rev-parse', 'refs/heads/graphyard/gy-5-1', 'refs/heads/graphyard/gy-7-1')).split('\n') as [string, string];
    const w = await fx.submittedItem(7, head7);
    const head = head7;
    const reason = 'trial failed: tests tests/app.test.ts';
    const refused = await fx.request(token(coordinator), `work/${w.id}/merge-record`, { kind: 'refused', head, reason, cause: 'trial-failed' });
    assert.equal(refused.status, 200, JSON.stringify(refused.body));
    let doc = await fx.document(w.id);
    assert.deepEqual([doc.mergeLedger?.state, doc.mergeLedger?.head, doc.mergeLedger?.refusal], ['refused', head, { kind: 'merge', reason, cause: 'trial-failed' }]);
    assert.ok(doc.gates.find(gate => gate.name === 'test')!.reasons.includes(trialRefusal(head, doc.candidate!.baseSha)), 'the refusal stands where the trial would');
    assert.equal(trialFailedGround(doc), `the merge writer's trial of candidate ${head.slice(0, 12)} failed (${reason})`);
    assert.equal(nextToMerge([doc], snapshotLedger([doc]), start), null, 'the refused head waits for its rework, not a second trial');
    const rework = trialFailureRework(doc, head, reason);
    const applied = await fx.request(token(admin), `work/${w.id}/rework`, { reason: rework.reason, previousWorkerStopped: true });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    doc = await fx.document(w.id);
    assert.equal(doc.reworkRequested, true, 'the item returns to a worker');
    assert.equal(doc.lease, null);
    // A refusal for another head, or because the base moved, grounds nothing.
    assert.equal(trialFailedGround({ ...doc, candidate: { ...doc.candidate!, sha: head5 } } as Work), null);
    assert.equal(trialFailedGround({ ...doc, mergeLedger: { ...doc.mergeLedger!, refusal: { kind: 'merge', reason: unmovedTipReason('main', tip) } } } as Work), null);
  } finally { await fx.close(); }
});

test('unit:superseded-intent-settles — an item resubmitted with a new head while its intent on the old head is open settles through the real merge-record route: the next cycle records the old intent refused, the queue unblocks, another head merges, and the new head is trialled; a superseded intent the base holds settles refused without delivering; a 409 is adopted at once, not replayed', async () => {
  const submitBranchHeadOn = async (fx: Awaited<ReturnType<typeof isolatedFixture>>, n: number, head: string) => {
    const actor: Principal = { id: `implementer-superseded-${n}`, role: 'worker' };
    let item = await fx.engine.execute(admin, 'create', null, { type: 'chore', title: `Superseded fixture ${n}`, criteria: [{ id: 'AC-1', text: 'Behaves', proofs: ['unit:app-works', 'e2e:fixture'] }] }, randomUUID());
    item = await fx.engine.execute(admin, 'ready', item.id, {}, randomUUID());
    const pulled = await fx.engine.pullAssignment(actor, { work: item.id }, randomUUID());
    assert.ok(pulled.assigned, JSON.stringify(pulled.refused)); item = pulled.assigned!;
    await fx.engine.execute(actor, 'workspace', item.id, { epoch: 1, host: 'test', path: `/tmp/exec-sup-${n}`, branch: `graphyard/gy-${n}-1` }, randomUUID());
    return fx.engine.execute(actor, 'submit', item.id, { epoch: 1, head }, randomUUID());
  };
  const resubmitOn = async (fx: Awaited<ReturnType<typeof isolatedFixture>>, item: Work, n: number) => {
    const actor: Principal = { id: `implementer-superseded-${n}`, role: 'worker' };
    await fx.engine.execute(admin, 'rework', item.id, { reason: `${item.key} tries a new head`, previousWorkerStopped: true }, randomUUID());
    const pulled = await fx.engine.pullAssignment(actor, { work: item.id }, randomUUID());
    assert.ok(pulled.assigned, `rework of ${item.key} is claimable again: ${JSON.stringify(pulled.refused)}`);
    const epoch = pulled.assigned!.lease!.epoch;
    await fx.engine.execute(actor, 'workspace', item.id, { epoch, host: 'test', path: `/tmp/exec-resub-${n}`, branch: `graphyard/gy-${n}-1` }, randomUUID());
    const head = await fx.commitOn(`refs/heads/graphyard/gy-${n}-1`, item.candidate!.sha, { [`src/resub-${n}.ts`]: `export const resub${n} = ${epoch};\n` }, `resubmission of GY-${n}`);
    return fx.engine.execute(actor, 'submit', item.id, { epoch, head }, randomUUID());
  };
  await Promise.all([
    // AC-1: an open intent on the old head while the item already has a new one.
    (async () => {
      const fx = await isolatedFixture('superseded-intent-ac1');
      try {
        await fx.fastImport([
          { ref: 'refs/heads/graphyard/gy-8-1', from: fx.baseTip, message: 'change 8', files: { 'src/eight.ts': 'export const value8 = 8;\n' } },
          { ref: 'refs/heads/graphyard/gy-9-1', from: fx.baseTip, message: 'change 9', files: { 'src/nine.ts': 'export const value9 = 9;\n' } },
        ]);
        const [head8, head9] = (await gitAsync(fx.checkout, 'rev-parse', 'refs/heads/graphyard/gy-8-1', 'refs/heads/graphyard/gy-9-1')).split('\n') as [string, string];
        const other = await submitBranchHeadOn(fx, 8, head8);
        const w = await submitBranchHeadOn(fx, 9, head9);
        const { reads, trials } = fx.fixtureReads();
        const tipA = await reads.fetch();
        const mergedA = await reads.merge(head9, tipA);
        assert.ok('mergeSha' in mergedA);
        const mergeA = (mergedA as { mergeSha: string }).mergeSha;
        await fx.record(w, { kind: 'intent', head: head9, baseTip: tipA, mergeSha: mergeA, risk: 'normal', at: iso(start) });
        const resubmitted = await resubmitOn(fx, w, 9);
        const newHead = resubmitted.candidate!.sha;
        assert.notEqual(newHead, head9);
        let docA = await fx.document(w.id);
        assert.equal(docA.mergeLedger?.state, 'intent', 'the old intent is still open');
        assert.deepEqual(mergeQueue([docA, await fx.document(other.id)], snapshotLedger([docA, await fx.document(other.id)]), start).blockedBy, docA.key, 'the open intent blocks the queue');
        // The next cycle records the old intent refused through the real route.
        const settled = await reconcileIntents(reads, [docA, await fx.document(other.id)], snapshotLedger([docA, await fx.document(other.id)]));
        assert.deepEqual(settled, [{ key: w.key, mergeSha: mergeA, outcome: 'requeued' }]);
        docA = await fx.document(w.id);
        assert.deepEqual([docA.mergeLedger?.state, docA.mergeLedger?.head], ['refused', head9]);
        assert.equal(docA.mergeLedger?.refusal?.reason, supersededIntentReason(w.key, head9, newHead));
        assert.equal(docA.stage === 'done', false, 'refusing the old head delivers nothing');
        // The queue is no longer blocked: the older head merges, then the new head is trialled.
        const after = mergeQueue([docA, await fx.document(other.id)], snapshotLedger([docA, await fx.document(other.id)]), start);
        assert.deepEqual([after.blockedBy, after.next?.key], [null, other.key]);
        const mergedOther = await mergeOne(reads, await fx.document(other.id));
        assert.equal(mergedOther.outcome, 'merged', "another item's head merges once the block lifts");
        const mergedNew = await mergeOne(reads, await fx.document(w.id));
        assert.equal(mergedNew.outcome, 'merged');
        assert.ok(trials.some(input => input.mergeSha === (mergedNew as { mergeSha: string }).mergeSha && input.mergeSha !== mergeA), 'the new head was trialled on its own merge commit');
        const doneA = await fx.document(w.id);
        assert.deepEqual([doneA.stage, doneA.delivery?.mergeSha], ['done', (mergedNew as { mergeSha: string }).mergeSha]);
      } finally { await fx.close(); }
    })(),
    // AC-2: a superseded intent whose merge commit the base holds settles refused, never delivered.
    (async () => {
      const fx = await isolatedFixture('superseded-intent-ac2');
      try {
        const head10 = await fx.commitOn('refs/heads/graphyard/gy-10-1', fx.baseTip, { 'src/ten.ts': 'export const value10 = 10;\n' }, 'change 10');
        const wC = await submitBranchHeadOn(fx, 10, head10);
        const { reads } = fx.fixtureReads();
        const tipC = await reads.fetch();
        const mergedC = await reads.merge(head10, tipC);
        assert.ok('mergeSha' in mergedC);
        const mergeC = (mergedC as { mergeSha: string }).mergeSha;
        await fx.record(wC, { kind: 'intent', head: head10, baseTip: tipC, mergeSha: mergeC, risk: 'normal', at: iso(start) });
        await fx.record(wC, { kind: 'trial', head: head10, baseTip: tipC, mergeSha: mergeC, outcome: 'verdict', build: 'pass', tests: { passed: 2, failed: [], files: 1 }, files: ['tests/app.test.ts'], proofs: { 'unit:app-works': { executed: 1, failed: 0 }, 'e2e:fixture': { executed: 1, failed: 0 } }, durationMs: 5, attempts: [] });
        assert.equal(await reads.push(mergeC, tipC), 'pushed');
        await fx.record(wC, { kind: 'pushed', mergeSha: mergeC, pushedAt: iso(start) });
        const resubmittedC = await resubmitOn(fx, wC, 10);
        assert.ok((await fx.firstParents()).includes(mergeC), 'the base holds the superseded merge commit');
        const settledC = await reconcileIntents(reads, [await fx.document(wC.id)], snapshotLedger([await fx.document(wC.id)]));
        assert.deepEqual(settledC, [{ key: wC.key, mergeSha: mergeC, outcome: 'requeued' }]);
        const docC = await fx.document(wC.id);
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
        const replayed = await replayUnconfirmed({ state, now: () => start, snapshot: { work: [await fx.document(wC.id)] }, performed } as unknown as Parameters<typeof replayUnconfirmed>[0], productionShapedRecord);
        assert.equal(replayed, true);
        assert.equal(sends, 1, 'the refused write is sent once, never replayed');
        assert.equal(state.mergeWriter.unconfirmed, undefined, 'a 409 answer leaves nothing owed');
        assert.ok(performed.some(action => /was refused/.test(action.detail) && /never sent again/.test(action.detail)), JSON.stringify(performed.map(action => action.detail)));
      } finally { await fx.close(); }
    })(),
  ]);
});
});
