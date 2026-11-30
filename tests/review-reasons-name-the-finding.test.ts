import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flowNumbers, type FlowItem } from '../src/flow-numbers.js';

// GY-4171: stored 2026-11-28 review and product-review verdicts and Lead reworks.
// On the base tip, reviewReason labeled 25 of 32 (78%) in the 6h window ending 22:30Z 'other',
// hiding what reviews actually refused. Each stored verdict now gets a label naming its finding kind,
// and at most one in five of the 6h window is labeled 'other'.

const now = Date.parse('2026-11-28T22:30:00Z');
const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
const tail = '. The verdict stands against the current head, so the item returns to a worker for the next round.';
const verdict = (key: string, minutesAgo: number, blocking: string, product = false) => ({
  kind: 'rework',
  at: at(minutesAgo),
  binding: `abc${minutesAgo}:verdict:review-codex`,
  reason: `${key}: ${product ? 'the product review' : 'review-codex'} requested changes on abc${minutesAgo}: BLOCKING: ${blocking}${tail}`,
});
const leadRework = (minutesAgo: number, reason: string) => ({
  kind: 'rework',
  at: at(minutesAgo),
  binding: null,
  reason,
});
const item = (key: string, events: FlowItem['events']): FlowItem => ({
  key, title: key, stage: 'build', stageEnteredAt: at(1), mergedAt: null, attempts: [], events,
});
const labelOf = (event: FlowItem['events'][number]) =>
  flowNumbers([item('GY-1', [event])], 6, now).reviewReasons[0]?.label;

test('integration:review-reasons-name-the-finding — stored 11-28 verdict texts of each kind get their finding label, not other', () => {
  const cases: { name: string; event: FlowItem['events'][number]; expected: string }[] = [
    {
      name: 'criterion unmet (GY-4160)',
      event: verdict('GY-4160', 20, 'src/daemon/cycle-batch-gate.ts:255 — AC-1.2 unmet: `shardedCatalog` checks `reasons.every(reason => missingImageFault(reason) !== null)`'),
      expected: 'criterion unmet',
    },
    {
      name: 'weakened assertion (GY-4170)',
      event: verdict('GY-4170', 25, 'tests/stale-trial-is-rerun-when-the-tip-moved-under-it.test.ts:148 — weakened assertion: deleting this file drops the only test that mergeWriterSummary passes untrialledLandings through'),
      expected: 'weakened assertion',
    },
    {
      name: 'flawed proof test from tests/ path (GY-4147)',
      event: verdict('GY-4147', 30, "tests/per-item-locking.test.ts:28 — The latency wrapper (pool.on('connect', ...)) now sits inside useTestStore's ready callback, which runs after store.init()"),
      expected: 'flawed proof test',
    },
    {
      name: 'wrong file or path (GY-4125 code review)',
      event: verdict('GY-4125', 35, "src/install/paths.ts:190 — resolveDeployEnvFile reports compose/server.env or local-server.json as the install's deploy env file. The code keeps the install's deploy variables in <installDir>/deploy.env"),
      expected: 'wrong file or path',
    },
    {
      name: 'wrong file or path (GY-4125 product review)',
      event: verdict('GY-4125', 40, "CLI mainworks paths — reports `<checkout>/.mainworks/master-inbox` (from `masterInboxDirectory(checkout)` in `src/master/inbox.ts`) as `inbox` instead of the install's real inbox `installInboxDirectory(configDir)`", true),
      expected: 'wrong file or path',
    },
    {
      name: 'wrong file or path (GY-4078 --home paths)',
      event: verdict('GY-4078', 45, "src/master/dispatch.ts:396 — Remote worker launches still hand over `--home` paths from the launching machine's own disk and never pass the `--login-home-url` flags"),
      expected: 'wrong file or path',
    },
    {
      name: 'scope (GY-4160 unanchored regex)',
      event: verdict('GY-4160', 50, 'src/merge-writer/trial-load.ts:252 — missingImageFault is an unanchored regex applied to the full output of failed steps'),
      expected: 'scope',
    },
    {
      name: 'scope (GY-4120 clears on every code-review verdict)',
      event: verdict('GY-4120', 55, "src/server/review-verdict.ts:287 — `if (!product || productVerdict !== 'could-not-run')` clears the item's recorded product-review contained failure on every code-review verdict", true),
      expected: 'scope',
    },
    {
      name: 'build or type error (GY-4010 module load time)',
      event: verdict('GY-4010', 60, "src/host-shim.ts:111 — Top-level readFileSync(new URL(`../deploy/shares/${host}.json`, import.meta.url), 'utf8') runs at module load time in dist/server.mjs"),
      expected: 'build or type error',
    },
    {
      name: 'build or type error (typecheck)',
      event: verdict('GY-4100', 62, 'src/server/index.ts:14 — type error: Property `reviewReasons` does not exist on type `FlowNumbers`'),
      expected: 'build or type error',
    },
    {
      name: 'UX / UI defect (GY-4087 UX standard)',
      event: verdict('GY-4087', 65, "the unreachable state breaks the UX standard. (1) The warning's next step is not one line. The inline command renders as a full-width code block", true),
      expected: 'UI defect',
    },
    {
      name: 'UX / UI defect (GY-4078 Settings Agents false state)',
      event: verdict('GY-4078', 70, "FLOW Settings → Agents, account list — 'which factories use it' shows whatever the owner typed into the Advanced box, so the Login column can name factories that don't use the account (a false state)", true),
      expected: 'UI defect',
    },
    {
      name: 'security defect (GY-4086 leaked secret)',
      event: verdict('GY-4086', 75, 'src/master/confinement.ts:186 — Leaked secret: credentialMaskFor only masks config.loginHome?.tokenFile, leaving the default ~/.config/mainworks/login-home.token readable'),
      expected: 'security defect',
    },
    {
      name: 'missed sibling (GY-4152 loop vs CLI)',
      event: verdict('GY-4152', 80, 'src/daemon/lead-repair.ts:103 — Duplicate refusal fails for long faults. The loop fingerprints the last 1000 characters of the fault, while the CLI (src/cli/master/operations.ts:72,75) fingerprints the first 500 characters'),
      expected: 'missed sibling',
    },
  ];

  for (const { name, event, expected } of cases) {
    const label = labelOf(event);
    assert.notEqual(label, 'other', `${name} must not be labeled 'other'`);
    assert.equal(label, expected, `${name} label`);
  }

  // GY-4294: Lead reworks count under 'lead', never under 'review' or reviewReasons.
  const leadFlow = flowNumbers([item('GY-4149', [leadRework(85, 'All three refusals were the trial-host fault (missing mainworks-trial:local, GY-4160), now cleared: trials build again since 17:27Z. Resubmit approved head 8dae265e36d7 unchanged; requirements unchanged.')])], 6, now);
  assert.equal(leadFlow.rework.lead, 1);
  assert.equal(leadFlow.rework.review, 0);
  assert.deepEqual(leadFlow.reviewReasons, []);
});

test('integration:review-reasons-name-the-finding — replayed over the stored 11-28 6h window, at most one in five verdicts is labeled other', () => {
  // Representative 6h window from 2026-11-28 (16:30Z–22:30Z): 11 review/product-review verdicts + 6 Lead host-fault resubmits.
  const events: FlowItem['events'] = [
    verdict('GY-4147', 356, "tests/per-item-locking.test.ts:28 — The latency wrapper (pool.on('connect', ...)) now sits inside useTestStore's ready callback, which runs after store.init()"),
    verdict('GY-4125', 347, "src/install/paths.ts:190 — resolveDeployEnvFile reports compose/server.env or local-server.json as the install's deploy env file. The code keeps the install's deploy variables in <installDir>/deploy.env"),
    verdict('GY-4125', 332, "CLI mainworks paths — reports `<checkout>/.mainworks/master-inbox` (from `masterInboxDirectory(checkout)` in `src/master/inbox.ts`) as `inbox` instead of the install's real inbox `installInboxDirectory(configDir)`", true),
    verdict('GY-4120', 331, "src/server/review-verdict.ts:287 — `if (!product || productVerdict !== 'could-not-run')` clears the item's recorded product-review contained failure on every code-review verdict", true),
    verdict('GY-4120', 305, "FLOW master status — a failed builder launch now raises two attention lines for the same item. AC-1 forbids duplicate lines.", true),
    verdict('GY-4010', 289, "src/host-shim.ts:111 — Top-level readFileSync(new URL(`../deploy/shares/${host}.json`, import.meta.url), 'utf8') runs at module load time in dist/server.mjs"),
    verdict('GY-4160', 238, 'src/daemon/cycle-batch-gate.ts:255 — AC-1.2 unmet: `shardedCatalog` checks `reasons.every(reason => missingImageFault(reason) !== null)`'),
    verdict('GY-4176', 118, 'src/merge-writer/trial.ts:1791 — A trial placed whole on a build machine still checks out, installs and builds on the Lead machine whenever the item has bound E2E proofs'),
    verdict('GY-4170', 80, 'tests/stale-trial-is-rerun-when-the-tip-moved-under-it.test.ts:148 — weakened assertion: deleting this file drops the only test that mergeWriterSummary passes untrialledLandings through'),
    verdict('GY-4087', 79, "the unreachable state breaks the UX standard. (1) The warning's next step is not one line. The inline command renders as a full-width code block", true),
    verdict('GY-4160', 24, 'src/merge-writer/trial-load.ts:252 — missingImageFault is an unanchored regex applied to the full output of failed steps'),
    leadRework(301, 'All three refusals were the trial-host fault (missing mainworks-trial:local, GY-4160), now cleared: trials build again since 17:27Z. Resubmit approved head 8dae265e36d7 unchanged; requirements unchanged.'),
    leadRework(295, 'Every merge-trial refusal was the trial-host fault (missing mainworks-trial:local, GY-4160), cleared at 17:27Z. Resubmit your current head unchanged; requirements unchanged.'),
    leadRework(284, 'Attempt 2 was the dashboard-version-label hang (GY-4156, fix in trial now); attempts 3-4 were the trial-host fault (missing mainworks-trial:local, GY-4160), cleared 17:27Z.'),
    leadRework(215, 'Your epoch-6 submission has no workspace record, so the merge writer can never observe or trial it (GY-4167). Resubmit head 35bb7b920e64 unchanged from the new epoch.'),
    leadRework(84, 'Stuck in build with no lease, no queued action and no next step (the GY-4134 fault); a fresh attempt implements the queue-ordering change as filed'),
    leadRework(25, 'All three refusals are browser or smoke steps flaking under host load in pages your diff does not change'),
  ];

  const flow = flowNumbers([item('GY-4171', events)], 6, now);
  const verdicts = events.filter(event => event.binding !== null);
  const total = flow.rework.review + flow.rework['product review'];
  assert.equal(total, verdicts.length);
  assert.equal(flow.rework.lead, events.length - verdicts.length);
  const other = verdicts.filter(event => labelOf(event) === 'other').length;
  assert.ok(other * 5 <= total, `expected at most 1/5 'other', got ${other}/${total}: ${JSON.stringify(flow.reviewReasons)}`);
  assert.ok(flow.reviewReasons.length > 0 && flow.reviewReasons[0].label !== 'other', `top reason should name the finding kind, got ${JSON.stringify(flow.reviewReasons)}`);
});
