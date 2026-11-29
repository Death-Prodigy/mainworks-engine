import { launchLegacyReview as launchReview } from './pending-review.js';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Work } from '../../src/model.js';
import { reconcileAutoDispatch } from '../../src/model-boundary/dispatch.js';
import { setupMaster } from '../../src/master/config.js';
import { type HerdrAgent } from '../../src/master/herdr.js';
import { type MasterConfig } from '../../src/master/profiles.js';
import { reconcileReviews, saveReviewerProfile } from '../../src/reviewer.js';
import type { DispatchEffects } from '../../src/dispatch/effects.js';
import { startedAtOnce } from './launch-shell.js';
import { temporaryDirectory } from './temp-dirs.js';
import { observationFixture } from './observation-fixture.js';
import { workFixture } from './work-fixture.js';
// Time-bomb allowance (GY-1694): the 2026-10-01T10:00Z at stamps createdAt, stageEnteredAt and evidence of fixture items; new Date() is the clock handed to reconcileAutoDispatch and stamps snapshots and token expiries nothing ages.

// The automatic-review fleet (GY-1072): a master over a stubbed Herdr, and
// review requests for it, shared by tests/automatic-review-concurrency.test.ts and the soak.

const launcher = fileURLToPath(new URL('../../bin/graphyard.mjs', import.meta.url));
const sha40 = (label: string) => label.replace(/[^a-f0-9]/g, '0').padEnd(40, 'f').slice(0, 40);
const B = sha40('b1');
const at = '2026-10-01T10:00:00.000Z';
export const requestId = (n: number) => createHash('sha256').update(`gy-1072-review-${n}`).digest('hex').slice(0, 32);

/** A submitted, observed candidate for item N (its HEAD-th head) with an open review request under a fixed id. */
export function requested(n: number, head = 1): Work {
  const now = new Date();
  const candidate = { sha: sha40(head === 1 ? `a${n}` : `a${n}e${head}`), baseSha: B, pr: 500 + n, branch: `graphyard/gy-${500 + n}-1`, author: 'implementer' };
  const item = workFixture({ id: `work-${500 + n}`, key: `GY-${500 + n}`, title: `Item ${n}`, priority: 0, criteria: [{ id: 'AC-1', text: 'Unit', proofs: ['unit:review'] }],
    policy: { checks: ['test', 'typecheck'], review: true, reviewProvider: 'github' }, stage: 'review', revision: 7, createdAt: at, updatedAt: at, stageEnteredAt: at, epoch: 1, workspaces: [{ host: 'h', path: `/w/gy-${500 + n}`, branch: candidate.branch, epoch: 1, owner: 'implementer' }], candidate, submission: { epoch: 1, pr: candidate.pr },
    observation: observationFixture(candidate, { files: ['src/server/routes/a.ts'], scopeFiles: [{ path: 'src/server/routes/a.ts', status: 'modified', sha: sha40('s'), additions: 1, deletions: 1, binary: false }] }), gates: [{ name: 'ready', passed: true, reasons: [] }, { name: 'build', passed: true, reasons: [] }, { name: 'review', passed: false, reasons: ['Independent approval of the current commit is required'] }] } as never);
  // The review request follows the head's mechanical proofs (GY-115): it is the one a proven twin raises.
  const twin = structuredClone(item);
  twin.evidence = [{ id: 'twin-unit', proof: 'unit:review', sha: candidate.sha, baseSha: B, policyRevision: 1, producer: 'independent-runner', trusted: true, result: 'pass' as const, executed: 1, skipped: 0, at }] as Work['evidence'];
  reconcileAutoDispatch(twin, [twin], now);
  item.autoDispatch = { ...twin.autoDispatch!, producers: [], review: { ...twin.autoDispatch!.review!, id: requestId(head === 1 ? n : n * 100 + head) } };
  return item;
}

/**
 * A master with a stubbed Herdr: every typed launch becomes a visible agent,
 * and `pane close` removes one unless the test makes Herdr refuse it: `refuseClose` maps a pane to
 * how many more closes Herdr refuses (Infinity: every one). `closes` lists every close asked for.
 */
export async function fleet(reviewer: Record<string, unknown>, automatic: string | null) {
  const root = await temporaryDirectory('auto-review'), credentialDirectory = await temporaryDirectory('auto-review-credentials');
  execFileSync('git', ['init', '-q', root]); execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/project.git'], { cwd: root });
  const coordinatorStatus = async () => new Response(JSON.stringify({ actor: { id: 'master', role: 'coordinator' }, repository: 'owner/project', baseBranch: 'main', githubAppId: 1234 }));
  // A fresh checkout of the head (the private verification trial) has no .graphyard directory yet.
  await mkdir(join(process.cwd(), '.graphyard'), { recursive: true });
  await setupMaster(root, { url: 'https://graphyard.example', token: 'coordinator-token-'.padEnd(40, 'x'), cliPath: launcher, credentialDirectory, herdrWorkspace: 'wC', run: { worktreeRoot: await temporaryDirectory('review-checkouts', join(process.cwd(), '.graphyard')) } }, coordinatorStatus as typeof fetch);
  // Fake runtime launches must not load the host's project-level Claude settings.
  await saveReviewerProfile(root, { agentArgs: ['--setting-sources', 'user'], ...reviewer });
  await saveReviewerProfile(root, { name: 'spare-reviewer', agentName: 'review-spare', kind: 'claude' });
  if (automatic) {
    const file = join(root, '.graphyard/master.json');
    const current = JSON.parse(await readFile(file, 'utf8'));
    current.run.reviewerProfile = automatic;
    await writeFile(file, JSON.stringify(current, null, 2), { mode: 0o600 });
  }
  const agents: HerdrAgent[] = [];
  const calls: string[][] = [];
  const refuseClose = new Map<string, number>();
  const closes: string[] = [];
  let panes = 0;
  const run = (_command: string, args: string[]) => {
    calls.push(args);
    if (args[0] === 'tab' && args[1] === 'create') { panes++; return JSON.stringify({ result: { root_pane: { pane_id: `pane-${panes}`, tab_id: `tab-${panes}` } } }); }
    if (args[0] === 'agent' && args[1] === 'rename') { agents.push({ name: args[3], pane_id: args[2], agent_status: 'working' }); return JSON.stringify({ result: {} }); }
    if (args[0] === 'pane' && args[1] === 'close') {
      closes.push(args[2]);
      const refusals = refuseClose.get(args[2]) ?? 0;
      if (refusals > 0) { refuseClose.set(args[2], refusals - 1); throw new Error('herdr: timed out closing the pane'); }
      const index = agents.findIndex(agent => agent.pane_id === args[2]); if (index >= 0) agents.splice(index, 1); return JSON.stringify({ result: {} });
    }
    if (args[0] === 'pane' && args[1] === 'list') return JSON.stringify({ result: { panes: [] } });
    return startedAtOnce(args, 'working') ?? JSON.stringify({ result: {} });
  };
  const registerLaunch = async () => ({ launch: 'fixture-launch' });
  const effects = (items: () => Work[], config: () => MasterConfig, observe: NonNullable<Parameters<typeof reconcileReviews>[2]>['observe'] = () => null): DispatchEffects => ({
    snapshot: async () => ({ work: items(), now: new Date().toISOString() }),
    agents: () => [...agents],
    credentials: async list => Object.fromEntries(list.map(profile => [profile.name, { available: true, reason: null }])),
    reconcileReviews: (work, herdr, registry) => reconcileReviews(root, config(), { run, work, agents: herdr, observe, registry }),
    reconcileProducers: async () => ({ producers: [] }),
    launchReview: (work, request, profile, herdr, observedAt) => launchReview(root, work, profile.name, herdr, observedAt, { run, registerLaunch, requestId: request.id }),
    launchProducer: async () => { throw new Error('no producer is launched here'); },
    persist: async () => {},
  }) as DispatchEffects;
  return { root, agents, calls, closes, run, registerLaunch, refuseClose, effects };
}
export const starts = (calls: string[][]) => calls.filter(call => call[0] === 'agent' && call[1] === 'rename').map(call => call[3]);
