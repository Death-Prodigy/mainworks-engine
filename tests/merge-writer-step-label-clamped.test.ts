import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { runCycle } from '../src/daemon/cycle.js';
import { boundedPersist } from '../src/daemon/liveness.js';
import { emptyDaemonState, readDaemonState, writeDaemonState } from '../src/daemon/state.js';
import type { DaemonEffects } from '../src/daemon/effects.js';
import { masterConfigSchema } from '../src/master/profiles.js';

const start = Date.parse('2030-09-01T00:00:00Z');
const iso = new Date(start).toISOString();
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');

test('unit:merge-writer-step-label-clamped — a 300-character in-flight step and over-long merge-writer labels are clamped with an ellipsis so the cycle persists', async () => {
  const directory = await temporaryDirectory('merge-writer-step-label-clamped');
  const config = masterConfigSchema.parse({
    version: 1,
    url: 'https://graphyard.example',
    credentialFile: join(directory, 'coordinator.token'),
    cliPath: '/bin/graphyard',
    repository: 'owner/project',
    baseBranch: 'main',
    githubAppId: 1234,
    hostId: 'machine-a',
    masterAgentName: 'graphyard-master-project',
    workers: [],
  });

  const longStep = `running remote shard ${'x'.repeat(279)}`;
  assert.equal(longStep.length, 300);
  const longHost = `host-${'h'.repeat(250)}`;
  const longWaiting = `waiting-${'w'.repeat(600)}`;
  const longReason = `reason-${'r'.repeat(2200)}`;
  const longCase = `case-${'c'.repeat(600)}`;
  const longHeld = `held-${'k'.repeat(250)}`;

  const state = emptyDaemonState(config);
  state.mergeWriter.queue = [{ key: 'GY-1', id: 'w1', head: sha('h1'), submittedAt: iso, waitingMs: 0, waiting: longWaiting }];
  state.mergeWriter.inFlight = {
    key: 'GY-2', id: 'w2', head: sha('h2'), startedAt: iso, attempt: 'att-1',
    step: longStep, stepStartedAt: iso, host: longHost,
    revert: { serve: sha('s1'), mergeSha: sha('m1'), revertSha: sha('r1'), baseTip: sha('b1'), failingCase: longCase, failingStep: longReason, failingReason: longReason },
  };
  state.mergeWriter.inFlights = [{
    key: 'GY-2', id: 'w2', head: sha('h2'), startedAt: iso, attempt: 'att-1',
    step: longStep, stepStartedAt: iso, host: longHost,
  }];
  state.mergeWriter.refusals = [{ key: 'GY-3', head: sha('h3'), reason: longReason, at: iso }];
  state.mergeWriter.reworks = [{ key: 'GY-3', id: 'w3', head: sha('h3'), reason: longReason, refusedAt: iso, attempts: 1, lastError: longReason }];
  state.mergeWriter.progress = { at: iso, what: longReason };
  state.mergeWriter.timeouts = [{ key: 'GY-4', id: 'w4', head: sha('h4'), at: iso, count: 1, othersPassed: false, reason: longReason }];
  state.mergeWriter.pushHold = { reason: longWaiting, held: [longHeld], since: iso };
  state.mergeWriter.unconfirmed = [{ key: 'GY-5', id: 'w5', attempt: 'att-5', write: 1, event: {}, sentAt: iso, replays: 1, lastError: longReason }];
  state.mergeWriter.serveRevert = {
    lastVerified: sha('v1'),
    reverts: [{ serve: sha('s1'), culprit: 'GY-6', mergeSha: sha('m1'), revertSha: sha('r1'), reland: null, failingCase: longCase, failingStep: longReason, failingReason: longReason, at: iso }],
    held: { serve: sha('s2'), culprit: 'GY-7', reason: longReason, at: iso },
    retry: { serve: sha('s3'), culprit: 'GY-8', mergeSha: sha('m3'), baseTip: sha('b3'), reason: longReason, at: iso },
    answered: null,
  };

  const effects: DaemonEffects = boundedPersist({
    snapshot: async () => ({ work: [], now: iso }),
    agents: () => [],
    credentials: async () => ({}),
    closeSession: () => {},
    dispatch: async () => ({ pane: 'p1', epoch: 1 }),
    persist: next => writeDaemonState(config, next),
  });

  await runCycle(config, state, effects, () => start);

  const saved = await readDaemonState(process.cwd(), config);
  const expectedStep = `${longStep.slice(0, 99)}…`;
  assert.equal(saved.mergeWriter.inFlight?.step, expectedStep);
  assert.equal(saved.mergeWriter.inFlight?.step?.length, 100);
  assert.equal(saved.mergeWriter.inFlights?.[0]?.step, expectedStep);
  assert.equal(saved.mergeWriter.inFlights?.[0]?.step.length, 100);
  assert.equal(saved.mergeWriter.inFlight?.host, `${longHost.slice(0, 199)}…`);
  assert.equal(saved.mergeWriter.inFlights?.[0]?.host, `${longHost.slice(0, 199)}…`);
  assert.equal(saved.mergeWriter.inFlight?.revert?.failingCase, `${longCase.slice(0, 499)}…`);
  assert.equal(saved.mergeWriter.inFlight?.revert?.failingStep, `${longReason.slice(0, 1999)}…`);
  assert.equal(saved.mergeWriter.inFlight?.revert?.failingReason, `${longReason.slice(0, 1999)}…`);
  assert.equal(saved.mergeWriter.queue[0]?.waiting, `${longWaiting.slice(0, 499)}…`);
  assert.equal(state.mergeWriter.refusals[0]?.reason, `${longReason.slice(0, 1999)}…`);
  assert.equal(saved.mergeWriter.reworks[0]?.reason, `${longReason.slice(0, 1999)}…`);
  assert.equal(saved.mergeWriter.reworks[0]?.lastError, `${longReason.slice(0, 1999)}…`);
  assert.equal(saved.mergeWriter.progress?.what, `${longReason.slice(0, 1999)}…`);
  assert.equal(saved.mergeWriter.timeouts?.[0]?.reason, `${longReason.slice(0, 1999)}…`);
  assert.equal(saved.mergeWriter.pushHold?.reason, `${longWaiting.slice(0, 499)}…`);
  assert.equal(saved.mergeWriter.pushHold?.held[0], `${longHeld.slice(0, 199)}…`);
  assert.equal(saved.mergeWriter.unconfirmed?.[0]?.lastError, `${longReason.slice(0, 1999)}…`);
  assert.equal(saved.mergeWriter.serveRevert?.reverts[0]?.failingCase, `${longCase.slice(0, 499)}…`);
  assert.equal(saved.mergeWriter.serveRevert?.reverts[0]?.failingStep, `${longReason.slice(0, 1999)}…`);
  assert.equal(saved.mergeWriter.serveRevert?.reverts[0]?.failingReason, `${longReason.slice(0, 1999)}…`);
  assert.equal(saved.mergeWriter.serveRevert?.held?.reason, `${longReason.slice(0, 1999)}…`);
  assert.equal(saved.mergeWriter.serveRevert?.retry?.reason, `${longReason.slice(0, 1999)}…`);
});
