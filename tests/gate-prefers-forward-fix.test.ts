import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { gateRecordPath, readGateRecord, runGate, writeGateRecord, type GatePorts } from '../src/batch-gate.js';
import type { ServeLanding } from '../src/merge-writer/serve-revert.js';
import type { Work } from '../src/model.js';
import { commandCase, cycleUntil, git, pipelineWorld, repository, worldLoop } from './helpers/pipeline-world.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gateRecord } from './helpers/gate-world.js';

// GY-4337: Before bisecting, and between bisect steps, the release check runs the failing checks
// once on main's newest tip; if they pass there, it drops the bisect, reverts nothing, and verifies
// the newest tip instead. If they still fail there, it bisects and reverts as today. One log line
// names which happened and the tip it checked.

const item = (key: string, proofs: string[]): Work => ({
  id: `work-${key}`, key, title: `${key} change`, description: `${key} change`, type: 'feature', priority: 2,
  criteria: [{ id: 'AC-1', text: `${key} works`, proofs }], mergeLedger: null,
} as unknown as Work);
const sha = (n: number) => `${n}`.repeat(40).slice(0, 40);
const landing = (n: number): ServeLanding => ({
  sha: sha(n), before: sha(n - 1), subject: `Merge GY-${n}`, item: item(`GY-${n}`, [`e2e:case-${n}`]),
});

function gatePorts(
  allLandings: () => ServeLanding[],
  fails: (commit: string, check: string, call: number) => boolean,
  options: {
    initialTip: string;
    onRun?: (commit: string, checks: readonly string[], call: number) => void;
    revert?: (culpritKey: string) => { revertSha: string } | { held: string };
  },
) {
  let clock = 0, calls = 0, tip = options.initialTip;
  const runs: { commit: string; checks: string[] }[] = [];
  const reverted: string[] = [];
  const logs: string[] = [];
  const ports: GatePorts = {
    now: () => clock,
    fetch: async () => tip,
    landings: async (_from, to) => {
      const list = allLandings();
      const idx = list.findIndex(entry => entry.sha === to);
      return idx >= 0 ? list.slice(0, idx + 1) : list;
    },
    files: async () => ['src/a.ts'],
    catalog: async () => ['create-work-item', 'smoke', ...allLandings().flatMap(entry => entry.item!.criteria.flatMap(c => c.proofs.filter(p => p.startsWith('e2e:')).map(p => p.slice(4))))],
    core: async () => ['create-work-item', 'smoke'],
    run: async (commit, checks) => {
      const call = calls++;
      runs.push({ commit, checks: [...checks] });
      options.onRun?.(commit, checks, call);
      const expanded = checks.flatMap(check => check === 'affected' ? ['test:tests/a.test.ts'] : [check]);
      return expanded.filter(check => fails(commit, check, call));
    },
    revert: async culprit => {
      reverted.push(culprit.item.key);
      const result = options.revert ? options.revert(culprit.item.key) : { revertSha: sha(9) };
      if ('revertSha' in result) tip = result.revertSha;
      return result;
    },
    file: async () => ({ item: 'GY-999' }),
    log: line => { logs.push(line); },
  };
  return { ports, runs, reverted, logs, setTip: (next: string) => { tip = next; } };
}

test('integration:gate-prefers-forward-fix — re-checks failing checks on main newest tip before bisecting and between bisect steps, verifies newer tip with no revert when fixed, and bisects/reverts when still failing', async () => {
  const verified = sha(1);

  // 1. Forward fix lands before bisecting: failing check passes on main's newest tip ->
  //    drops bisect, reverts nothing, verifies the newer tip, logs one line naming outcome and tip.
  {
    const batch = [landing(2), landing(3), landing(4)];
    const fix = landing(5);
    let currentLandings = [...batch];
    let setTip!: (next: string) => void;
    const world = gatePorts(
      () => currentLandings,
      (commit, check) => check === 'e2e:smoke' && [sha(2), sha(3), sha(4)].includes(commit),
      {
        initialTip: sha(4),
        // After the rerun on sha(4) confirms e2e:smoke fails, a forward-fix commit merges onto main.
        onRun: (commit, checks) => {
          if (commit === sha(4) && checks.length === 1 && checks[0] === 'e2e:smoke') {
            currentLandings = [...batch, fix];
            setTip(fix.sha);
          }
        },
      },
    );
    setTip = world.setTip;
    const record = gateRecord(verified, { repository });
    const outcome = await runGate(world.ports, record);
    assert.equal(outcome.outcome, 'verified', JSON.stringify(outcome));
    assert.equal(outcome.tip, fix.sha, 'verifies the newer tip instead of the broken batch tip');
    assert.equal(record.verified, fix.sha);
    assert.deepEqual(world.reverted, [], 'reverts nothing when main already fixed the failing check');
    // No bisect prefix runs on sha(2) or sha(3).
    assert.equal(world.runs.some(r => r.commit === sha(2) || r.commit === sha(3)), false, `expected no bisect runs, got: ${JSON.stringify(world.runs)}`);
    // One check of the failing check on fix.sha, followed by full verification of fix.sha.
    const onFix = world.runs.filter(r => r.commit === fix.sha);
    assert.equal(onFix.length, 2, `expected re-check then full verify on newest tip, got: ${JSON.stringify(onFix)}`);
    assert.deepEqual(onFix[0]!.checks, ['e2e:smoke']);
    assert.ok(onFix[1]!.checks.includes('build') && onFix[1]!.checks.includes('e2e:smoke'), `expected full gate checks on newest tip: ${JSON.stringify(onFix[1])}`);
    // One log line names that it passed and names the tip it checked.
    assert.equal(world.logs.length, 1, `expected one log line, got: ${JSON.stringify(world.logs)}`);
    assert.match(world.logs[0]!, new RegExp(`passed.*${fix.sha.slice(0, 12)}`, 'i'), world.logs[0]);
  }

  // 2. Forward fix lands between bisect steps: bisect starts (main had not moved), step 1 runs,
  //    then a fix merges -> stops bisecting before step 2, reverts nothing, verifies the newer tip.
  {
    const batch = [landing(2), landing(3), landing(4), landing(5)];
    const fix = landing(6);
    let currentLandings = [...batch];
    let setTip!: (next: string) => void;
    let bisectSteps = 0;
    const world = gatePorts(
      () => currentLandings,
      (commit, check) => check === 'e2e:smoke' && [sha(3), sha(4), sha(5)].includes(commit),
      {
        initialTip: sha(5),
        onRun: (commit, checks) => {
          // Bisect step 1 runs on sha(3) (middle of [GY-2, GY-3, GY-4, GY-5]).
          if (commit === sha(3) && checks.length === 1 && checks[0] === 'e2e:smoke') {
            bisectSteps++;
            currentLandings = [...batch, fix];
            setTip(fix.sha);
          } else if (commit === sha(2) && checks.length === 1 && checks[0] === 'e2e:smoke') {
            bisectSteps++;
          }
        },
      },
    );
    setTip = world.setTip;
    const record = gateRecord(verified, { repository });
    const outcome = await runGate(world.ports, record);
    assert.equal(outcome.outcome, 'verified', JSON.stringify(outcome));
    assert.equal(outcome.tip, fix.sha);
    assert.equal(record.verified, fix.sha);
    assert.deepEqual(world.reverted, [], 'reverts nothing when forward fix lands mid-bisect');
    assert.equal(bisectSteps, 1, 'stopped bisecting after step 1 instead of running step 2 on sha(2)');
    assert.equal(world.logs.length, 1, `expected one log line, got: ${JSON.stringify(world.logs)}`);
    assert.match(world.logs[0]!, new RegExp(`passed.*${fix.sha.slice(0, 12)}`, 'i'), world.logs[0]);
  }

  // 3. Newest tip still fails the failing check -> runs the check ONCE on the newest tip, logs one
  //    line naming that it still failed and the tip it checked, and bisects and reverts as today.
  {
    const batch = [landing(2), landing(3), landing(4)];
    const stillBroken = landing(5);
    let currentLandings = [...batch];
    let setTip!: (next: string) => void;
    const world = gatePorts(
      () => currentLandings,
      (commit, check) => check === 'e2e:smoke' && [sha(3), sha(4), sha(5)].includes(commit),
      {
        initialTip: sha(4),
        onRun: (commit, checks) => {
          if (commit === sha(4) && checks.length === 1 && checks[0] === 'e2e:smoke') {
            currentLandings = [...batch, stillBroken];
            setTip(stillBroken.sha);
          }
        },
        revert: culprit => {
          assert.equal(culprit, 'GY-3', 'bisects and identifies GY-3 as culprit');
          return { revertSha: sha(9) };
        },
      },
    );
    setTip = world.setTip;
    const record = gateRecord(verified, { repository });
    const outcome = await runGate(world.ports, record);
    assert.equal(outcome.outcome, 'reverted', JSON.stringify(outcome));
    assert.equal(outcome.culprit, 'GY-3');
    assert.deepEqual(world.reverted, ['GY-3']);
    // Re-checked on stillBroken.sha only ONCE even though bisect ran multiple steps.
    const onNewest = world.runs.filter(r => r.commit === stillBroken.sha);
    assert.equal(onNewest.length, 1, `expected newest tip checked once, got: ${JSON.stringify(onNewest)}`);
    assert.equal(world.logs.length, 1, `expected one log line, got: ${JSON.stringify(world.logs)}`);
    assert.match(world.logs[0]!, new RegExp(`still failed.*${stillBroken.sha.slice(0, 12)}`, 'i'), world.logs[0]);
  }
});

test('integration:gate-prefers-forward-fix — real git and batchGateStep verify a forward-fix commit on main with no revert', { timeout: 280_000 }, async () => {
  const world = await pipelineWorld('gate-prefers-forward-fix', {
    'e2e/cases/smoke.json': commandCase('smoke', `node --eval "process.exit(require('fs').existsSync('broken') ? 1 : 0)"`),
  });
  const gateFile = gateRecordPath(world.checkout), gate = () => readGateRecord(gateFile)!;
  let fixDir: string | null = null;
  try {
    await writeGateRecord(gateFile, gateRecord(world.base, { repository, diagnosticsAt: new Date().toISOString() }));
    const loop = worldLoop(world, { gate: false });
    // Land a change that breaks smoke on main while gating is off.
    const breaking = await world.submit('Change that breaks smoke', { 'broken': 'yes\n', 'feature.txt': 'kept\n' });
    await cycleUntil(loop, `${breaking.key} lands`, async () => (await world.work()).find(entry => entry.id === breaking.id)?.stage === 'done');
    const brokenTip = world.main();

    // Start the gate on brokenTip, then merge a forward fix onto main while the gate is running on brokenTip.
    loop.gating(true);
    let fixMerged = false;
    let fixTip = '';
    const pushFix = async () => {
      if (fixMerged) return;
      // Wait until the gate has started running on brokenTip (record.inFlight?.tip === brokenTip).
      if (gate().inFlight?.tip !== brokenTip) return;
      fixMerged = true;
      fixDir = await temporaryDirectory('forward-fix-pusher');
      git(world.checkout, 'clone', '-q', world.origin, fixDir);
      git(fixDir, 'rm', '-q', 'broken');
      git(fixDir, 'commit', '-q', '-m', 'Forward fix: remove broken file');
      git(fixDir, 'push', '-q', 'origin', 'HEAD:main');
      fixTip = world.main();
    };

    await cycleUntil(loop, 'the gate verifies the forward-fix tip with no revert', async () => {
      await pushFix();
      const current = gate();
      if ((current.reverts?.length ?? 0) > 0 || current.lastOutcome?.outcome === 'reverted') {
        assert.fail(`expected gate to verify forward-fix tip without reverting, got: ${JSON.stringify(current.lastOutcome)}`);
      }
      return fixMerged && current.verified === fixTip;
    }, 180_000);

    const record = gate();
    assert.equal(record.verified, fixTip, 'gate verified the forward-fix tip');
    assert.equal(record.lastOutcome?.outcome, 'verified');
    assert.deepEqual(record.reverts ?? [], [], 'no revert was recorded');
    const subjects = git(world.origin, 'log', '--format=%s', `${world.base}..main`).split('\n').filter(Boolean);
    assert.equal(subjects.some(s => s.startsWith('Revert')), false, `expected no Revert commit on main, got: ${JSON.stringify(subjects)}`);
    // Both the original feature file and the forward fix are on main.
    git(world.checkout, 'fetch', '-q', 'origin', 'main');
    git(world.checkout, 'checkout', '-q', '--detach', fixTip);
    assert.equal(existsSync(join(world.checkout, 'feature.txt')), true, 'original change stayed on main without revert/re-land');
    assert.equal(existsSync(join(world.checkout, 'broken')), false, 'forward fix is on main');
    // One log line names the forward-fix pass and the tip it checked.
    assert.ok(loop.lines.some(line => /passed/i.test(line) && line.includes(fixTip.slice(0, 12))),
      `expected log line naming passed and ${fixTip.slice(0, 12)}, got:\n${loop.lines.join('\n')}`);
  } finally {
    if (fixDir) await rm(fixDir, { recursive: true, force: true });
    await world.close();
  }
});
