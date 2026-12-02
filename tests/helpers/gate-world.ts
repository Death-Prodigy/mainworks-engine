import type { TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bootstrapGate, gateRecordPath, readGateRecord, writeGateRecord, type GatePorts, type GateRecord } from '../../src/batch-gate.js';
import type { MergeWriterReads } from '../../src/daemon/cycle-merge-writer.js';
import { emptyDaemonState } from '../../src/daemon/state.js';
import type { MergeTrialRun } from '../../src/merge-writer/executor.js';
import { slotsDirectoryVariable } from '../../src/master/verification-slots.js';
import { temporaryDirectory } from './temp-dirs.js';
import { git, gitRepo } from './git-repo.js';
import { patchEnv } from './env.js';

// GY-4466: the one world the batch gate tests share. A pusher repository with a bare origin, the
// changes that land on main past its verified base, the coordinator checkout cloned from it with
// main-gate.json bootstrapped at that base, and the merge-writer reads and loop cycle over them.

export const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } as NodeJS.ProcessEnv;
export const passingTrial = { build: 'pass', tests: { passed: 1, failed: [], files: 1 }, durationMs: 1, logTail: '', files: [], proofs: {}, e2e: [] } as unknown as MergeTrialRun;
export const iso = (at: number) => new Date(at).toISOString();

/** A gate record bootstrapped at `verified` (repository owner/project), with `fields` over it. */
export const gateRecord = (verified: string, fields: Partial<GateRecord> = {}): GateRecord => ({ ...bootstrapGate('owner/project', verified), ...fields });

/** Pure gate ports with no-op defaults and `overrides` over them. */
export const gatePortsFixture = (overrides: Partial<GatePorts> = {}): GatePorts => ({
  now: () => Date.now(), fetch: async () => 'b'.repeat(40), landings: async () => [], files: async () => ['src/a.ts'],
  catalog: async () => [], core: async () => [], run: async () => [], revert: async () => { throw new Error('unused'); }, file: async () => ({ item: null }), ...overrides,
});

export interface GateWorldOptions {
  repository?: string;
  /** The gate's clock starts here (default now). */
  start?: number;
  /** Files of main's verified base besides graphyard.json. */
  files?: Record<string, string>;
  /** What lands on main past the verified base before the coordinator clones (default one commit of f1.ts). */
  change?: (land: Land) => Promise<unknown>;
  /** A host heavy-job slots directory of this limit, in the test's own environment. */
  slots?: { t: TestContext; limit: number };
}

export interface Land {
  /** Commits `file` straight onto main and pushes; returns the commit. */
  commit(file: string, content: string, message: string): Promise<string>;
  /** Commits `file` on `branch`, merges it into main with --no-ff as `subject` and pushes; returns the merge. */
  merge(branch: string, file: string, content: string, message: string, subject: string): Promise<string>;
}

export async function gateWorld(label: string, options: GateWorldOptions = {}) {
  const { repository = 'owner/project', start = Date.now(), change = land => land.commit('f1.ts', 'ok\n', 'change 1') } = options;
  const base = await temporaryDirectory(label);
  const slots = join(base, 'heavy-jobs'), trialSlots = join(base, 'trial-slots');
  await mkdir(trialSlots, { recursive: true });
  if (options.slots) {
    await mkdir(slots, { recursive: true });
    await writeFile(join(slots, 'limit'), `${options.slots.limit}\n`);
    patchEnv({ [slotsDirectoryVariable]: slots }, options.slots.t);
  }
  const coordinator = join(base, 'coordinator');
  const { root: pusher, origin, head: verified } = await gitRepo({ root: join(base, 'pusher'), origin: true, files: { 'graphyard.json': '{}', ...options.files } });
  const put = async (file: string, content: string) => { await mkdir(dirname(join(pusher, file)), { recursive: true }); await writeFile(join(pusher, file), content); git(pusher, 'add', '.'); };
  const land: Land = {
    commit: async (file, content, message) => {
      await put(file, content);
      git(pusher, 'commit', '-q', '-m', message); git(pusher, 'push', '-q', 'origin', 'HEAD:main');
      return git(pusher, 'rev-parse', 'HEAD');
    },
    merge: async (branch, file, content, message, subject) => {
      git(pusher, 'checkout', '-q', '-b', branch);
      await put(file, content);
      git(pusher, 'commit', '-q', '-m', message);
      git(pusher, 'checkout', '-q', 'main');
      git(pusher, 'merge', '-q', '--no-ff', '-m', subject, branch); git(pusher, 'push', '-q', 'origin', 'HEAD:main');
      return git(pusher, 'rev-parse', 'HEAD');
    },
  };
  await change(land);
  const tip = git(pusher, 'rev-parse', 'HEAD');
  git(base, 'clone', '-q', origin, coordinator);
  const file = gateRecordPath(coordinator);
  await writeGateRecord(file, gateRecord(verified, { repository, diagnosticsAt: iso(start) }));
  let clock = start;
  const now = () => clock;
  const world = {
    base, slots, trialSlots, pusher, origin, coordinator, verified, tip, file, repository, now, ...land,
    advance: (ms: number) => { clock += ms; },
    /** main-gate.json as it stands on disk. */
    record: () => readGateRecord(file)!,
    /** A fresh gate record bootstrapped at the verified base. */
    bootstrap: () => gateRecord(verified, { repository }),
    fetch: async () => { git(coordinator, 'fetch', '-q', 'origin', 'main'); return git(coordinator, 'rev-parse', 'origin/main'); },
    git: async (args: readonly string[], extra?: Record<string, string>) => execFileSync('git', ['-C', coordinator, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...gitEnv, ...extra } }),
    /** The merge writer's reads over the coordinator, with `overrides`; a merge or a trial not overridden throws. */
    reads: (overrides: Partial<MergeWriterReads> = {}): MergeWriterReads => ({
      baseBranch: 'main', now, cores: 2, parallel: 1, fetch: world.fetch, git: world.git,
      merge: async () => { throw new Error('unused'); },
      trial: async () => { throw new Error('unused'); },
      push: async () => 'pushed', holds: async () => true, record: async () => undefined,
      gate: { root: coordinator, repository, slots: trialSlots },
      ...overrides,
    }),
    /** One loop cycle (its own fresh state) over `reads`. */
    cycle: (reads: MergeWriterReads) => {
      const state = emptyDaemonState({ url: 'http://127.0.0.1:1', repository } as any);
      return { state, effects: { mergeWriter: reads } as any, snapshot: { work: [], now: iso(clock) } as any, performed: [], now, log: () => {} };
    },
  };
  return world;
}
