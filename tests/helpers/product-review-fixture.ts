import { after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTestStore } from './test-store.js';
import { temporaryDirectory } from './temp-dirs.js';
import { gitRepo } from './git-repo.js';
import { workFixture } from './work-fixture.js';
import { until } from './until.js';
import { AgentRegistry } from '../../src/agent-registry.js';
import { proposedRuntimes } from '../../src/model/registry.js';
import type { Store } from '../../src/store.js';
import { loadMasterConfig, setupMaster } from '../../src/master/config.js';
import type { Principal, Work } from '../../src/model.js';
import { readReviewLedger, saveReviewerProfile } from '../../src/reviewer.js';
import { liveRun } from '../../src/runner/registry.js';

export const productReviewCoordinator: Principal = { id: 'graphyard-master', role: 'coordinator' };
export const productReviewCoordinatorToken = `${productReviewCoordinator.id}-token-${'x'.repeat(32)}`;
export const productReviewLauncher = fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url));
export const now = () => new Date().toISOString();

/** Run git or node in `cwd`; refuse any other command. */
export const runGitOrNode = (command: string, args: string[], options?: { cwd?: string }) => {
  if (command === 'git' || command === 'node') return execFileSync(command, args, { encoding: 'utf8', cwd: options?.cwd });
  throw new Error(`no ${command} here`);
};

export interface ProductReviewSetupContext {
  root: string;
  store: Store;
  url: string;
  base: string;
  git: (...args: string[]) => string;
  commit: (message: string) => string;
}

export interface ProductReviewFixtureOptions<T extends Record<string, unknown>> {
  files?: Record<string, string>;
  runtimes?: ('claude' | 'codex')[];
  concurrency?: number;
  browserTool?: boolean;
  worktreeRoot?: () => Promise<string>;
  proof?: string;
  criterionText?: string;
  file?: string;
  fileStatus?: 'added' | 'modified';
  setup?: (ctx: ProductReviewSetupContext) => Promise<T & { base?: string }>;
}

export interface ProductReviewFixture<T extends Record<string, unknown>> {
  store: Store;
  url: string;
  root: string;
  credentials: string;
  browserBin: string;
  base: string;
  commits: T;
  item: (key: string, head: string, overrides?: Partial<Work>) => Work;
  insert: {
    (work: Work): Promise<Work>;
    (key: string, head: string, overrides?: Partial<Work>): Promise<Work>;
  };
  stored: (id: string) => Promise<Work>;
  settled: (reviewIds: string | string[], timeoutMs?: number) => Promise<void>;
}

/**
 * Provision a test store, scratch Git repository, master config, agent registry, reviewer profile(s)
 * and optional stub `agent-browser` on PATH for product-review tests.
 */
export function useProductReviewFixture<T extends Record<string, unknown> = Record<string, never>>(
  label: string,
  options: ProductReviewFixtureOptions<T> = {},
): ProductReviewFixture<T> {
  const runtimes = options.runtimes ?? ['claude'];
  const proof = options.proof ?? `integration:${label}`;
  const criterionText = options.criterionText ?? 'The feature works for the person using it';
  const file = options.file ?? 'serve-it.mjs';
  const fileStatus = options.fileStatus ?? 'modified';
  let previousPath: string | undefined;

  const fx: ProductReviewFixture<T> = {
    store: undefined as unknown as Store,
    url: '',
    root: '',
    credentials: '',
    browserBin: '',
    base: '',
    commits: {} as T,
    item(key, head, overrides = {}) {
      const candidate = { sha: head, baseSha: fx.base, pr: 7, branch: `graphyard/${key.toLowerCase()}-1`, author: 'graphyard-claude-1' };
      return workFixture({
        id: randomUUID(), key, title: `Item ${key}`, priority: 1, stage: 'review', revision: 3, epoch: 1,
        criteria: [{ id: 'AC-1', text: criterionText, proofs: [proof] }],
        createdAt: now(), updatedAt: now(), stageEnteredAt: now(),
        workspaces: [{ host: 'h', path: '/w', branch: candidate.branch, epoch: 1, owner: 'graphyard-claude-1' }],
        candidate, submission: { epoch: 1, pr: 7 }, gates: [], implementers: ['graphyard-claude-1'],
        pipeline: { attempts: [], submittedAt: null, resubmittedAt: null, reworkRounds: 0, interventions: { blocked: 0, requirements: 0 } },
        observation: {
          source: 'control-plane', at: now(), candidate, checks: [], reviews: [], merged: false, mergeSha: null, mergeable: true, protected: false,
          files: [file], scopeFiles: [{ path: file, status: fileStatus, sha: head, additions: 1, deletions: 0, binary: false }],
          baseTip: fx.base, baseTipContained: true,
        } as never,
        ...overrides,
      });
    },
    async insert(workOrKey: Work | string, head?: string, overrides?: Partial<Work>) {
      const work = typeof workOrKey === 'string' ? fx.item(workOrKey, head!, overrides) : workOrKey;
      await fx.store.pool.query('INSERT INTO work_items(id, document) VALUES ($1,$2)', [work.id, JSON.stringify(work)]);
      return work;
    },
    async stored(id: string) {
      return (await fx.store.pool.query('SELECT document FROM work_items WHERE id=$1', [id])).rows[0].document as Work;
    },
    async settled(reviewIds: string | string[], timeoutMs = 10_000) {
      const ids = Array.isArray(reviewIds) ? reviewIds : [reviewIds];
      await until(async () => {
        const ledger = await readReviewLedger(fx.root);
        return ids.every(id => ledger.reviews.some(record => record.id === id && !liveRun(record.agentName) && (record.verdict || record.state !== 'pending')));
      }, ids.length > 1 ? 'both review runs to end' : 'the review run to end', timeoutMs, 25);
    },
  };

  useTestStore(label, { credentials: [{ ...productReviewCoordinator, token: productReviewCoordinatorToken }] }, async ctx => {
    fx.store = ctx.store;
    fx.url = ctx.url;
    ctx.engine.gitRunner = null;
    fx.root = await temporaryDirectory(`${label}-root`);
    fx.credentials = await temporaryDirectory(`${label}-credentials`);
    const repo = await gitRepo({ root: fx.root, files: options.files });
    const commit = (message: string) => { repo.git('add', '.'); repo.git('commit', '-qm', message); return repo.git('rev-parse', 'HEAD'); };
    repo.git('remote', 'add', 'origin', 'https://github.com/owner/project.git');
    if (repo.head) {
      fx.base = repo.head;
      repo.git('update-ref', 'refs/remotes/origin/main', fx.base);
    }
    if (options.setup) {
      const result = await options.setup({ root: fx.root, store: fx.store, url: fx.url, base: fx.base, git: repo.git, commit });
      if (result.base && !fx.base) {
        fx.base = result.base;
        repo.git('update-ref', 'refs/remotes/origin/main', fx.base);
      }
      fx.commits = result;
    }
    if (fx.base) repo.git('checkout', '-q', fx.base);
    const worktreeRoot = options.worktreeRoot ? await options.worktreeRoot() : await temporaryDirectory(`${label}-checkouts`);
    await setupMaster(fx.root, {
      url: fx.url, token: productReviewCoordinatorToken, cliPath: productReviewLauncher,
      credentialDirectory: fx.credentials, herdrWorkspace: 'w',
      run: { worktreeRoot, reviewerProfile: `product-${runtimes[0]}` },
    });
    const config = await loadMasterConfig(fx.root);
    const accounts = runtimes.map(kind => ({
      name: `product-${kind}-account`, runtime: kind, model: 'opus', credential: { host: config.hostId, home: null },
    }));
    await new AgentRegistry(fx.store).mutate(productReviewCoordinator, 'apply', {
      runtimes: proposedRuntimes.filter(runtime => runtimes.includes(runtime.name as 'claude' | 'codex')),
      models: [{ name: 'opus', id: 'opus' }],
      accounts,
      roles: [{ name: 'reviewer', accounts: accounts.map(account => account.name), concurrency: 8, policy: {} }],
      reason: 'fixture',
    }, randomUUID());
    for (const kind of runtimes) {
      await saveReviewerProfile(fx.root, {
        name: `product-${kind}`, agentName: `product-${kind}-1`, kind, agentArgs: [],
        accounts: [`product-${kind}-account`],
        ...(options.concurrency ? { concurrency: options.concurrency } : {}),
      });
    }
    if (options.browserTool !== false) {
      fx.browserBin = await temporaryDirectory(`${label}-browser`);
      await writeFile(join(fx.browserBin, 'agent-browser'), '#!/bin/sh\necho browser\n', { mode: 0o755 });
      previousPath = process.env.PATH;
      process.env.PATH = `${fx.browserBin}:${process.env.PATH ?? ''}`;
    }
  });

  if (options.browserTool !== false) {
    after(() => { if (previousPath !== undefined) process.env.PATH = previousPath; });
  }

  return fx;
}
