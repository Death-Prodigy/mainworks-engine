// GY-3123: the deploy watch runs its newly deployed code. A watch process that serves a commit
// whose code it is not running hands itself over — the invocation ends with the release handover,
// the launcher reloads the pointer the checkout published and restarts the watch on that code — so
// a rule the new code enforces (the batch gate's serve-only-verified) is in force from the next
// pass, and the deploy the handover follows neither rolls back nor runs again in the successor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bootstrapGate, gateRecordPath, writeGateRecord } from '../src/batch-gate.js';
import { readControlPlaneRecord, readDeployRecord } from '../src/deploy-watch.js';
import { startDeployWatchHarness } from './helpers/deploy-watch-harness.js';
import { until } from './helpers/until.js';
import { git } from './helpers/git-repo.js';

test('integration:deploy-watch-runs-deployed-code — a watch that deploys a commit changing the deploy-watch code hands over to it without losing the deploy, and the handed-over watch serves only the latest gate-verified commit, never an unverified main tip', { timeout: 300_000 }, async () => {
  const { repository, checkout, deploySrc, state, watch, record, controlRecord, servedTip, seedRelease, stop } = await startDeployWatchHarness('deploy-watch-runs-deployed-code');

  const buildsOf = async (sha: string) => {
    try { return ((await readFile(join(state, 'docker.log'), 'utf8')).match(new RegExp(`--tag mainworks-local:${sha.slice(0, 12)}( |$)`, 'gm')) ?? []).length; } catch { return 0; }
  };
  const markers = () => (watch.err.match(/running the deployed watch code/g) ?? []).length;
  const handovers = () => (watch.err.match(/release handover: retry/g) ?? []).length;
  const checkedAt = () => readControlPlaneRecord(controlRecord)?.checkedAt ?? null;
  /** The watch fetched `sha` as main's tip, and at least one more pass ran after that. */
  const passesBeyond = async (sha: string) => {
    await until(() => { try { return git(deploySrc, 'rev-parse', 'refs/remotes/origin/main') === sha; } catch { return false; } }, `main moved to ${sha.slice(0, 12)} in the deploy checkout`, 150_000, 50);
    const seen = checkedAt();
    await until(() => {
      const next = checkedAt();
      return next !== null && next !== seen;
    }, `a pass completed after main moved to ${sha.slice(0, 12)}`, 150_000, 50);
  };

  try {
    // A commit that changes the deploy-watch code: every pass of the new code says so.
    const watchSource = await readFile(join(checkout, 'src', 'deploy-watch.ts'), 'utf8');
    const marked = watchSource.replace('  for (;;) {\n    let served', `  for (;;) {\n    log('[mainworks-deploy] running the deployed watch code');\n    let served`);
    assert.notEqual(marked, watchSource, 'the fixture marks the deploy-watch code');
    await writeFile(join(checkout, 'src', 'deploy-watch.ts'), marked);
    git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'B: the deploy-watch code changes');
    const b = git(checkout, 'rev-parse', 'HEAD');
    git(checkout, 'push', '-q', 'origin', 'HEAD:main');
    // B's release is prepared while the watch passes over it (GY-4465: the bundle overlaps the waits).
    const bSeeded = seedRelease(b);

    // While the gate pins A, B is only an unverified main tip: fetched, never served.
    await passesBeyond(b);
    await passesBeyond(b);
    assert.notEqual(servedTip(), b, 'an unverified main tip is never served');
    assert.equal(await buildsOf(b), 0, 'the unverified tip is never built');
    assert.equal(markers(), 0, 'the old watch code still runs');
    const bBundle = await bSeeded;

    // The gate verifies B: the watch deploys it and hands itself over to its code.
    await writeGateRecord(gateRecordPath(checkout), bootstrapGate(repository, b));
    await until(() => servedTip() === b, 'B is served', 150_000, 50);
    await until(() => markers() > 0, 'the watch hands itself over to the new code', 150_000, 50);
    assert.ok(watch.err.includes('the watch hands itself over to'), 'the handover names what it does');
    await until(() => markers() > 1, 'a second pass runs on the new code', 150_000, 50);
    // The deploy the handover followed is neither lost nor redone: the record stands, one build.
    assert.equal(readDeployRecord(record)?.failed ?? null, null, 'nothing failed or rolled back');
    assert.equal(readDeployRecord(record)?.reason ?? null, null, 'the served tip is clean');
    assert.equal(await buildsOf(b), 1, 'the successor does not rebuild or redeploy the served commit');
    assert.ok(handovers() >= 1, 'the launcher reloaded the published pointer');

    // A newer unverified tip never serves; once verified, it does — and the watch follows it too.
    await writeFile(join(checkout, 'README.md'), `${await readFile(join(checkout, 'README.md'), 'utf8')}\nA later change.\n`);
    git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'C: a change that does not touch the watch');
    const c = git(checkout, 'rev-parse', 'HEAD');
    git(checkout, 'push', '-q', 'origin', 'HEAD:main');
    await seedRelease(c, bBundle);
    await passesBeyond(c);
    await passesBeyond(c);
    assert.equal(servedTip(), b, 'the handed-over watch still serves the verified commit only');
    assert.equal(await buildsOf(c), 0, 'the newer unverified tip is never built');
    await writeGateRecord(gateRecordPath(checkout), bootstrapGate(repository, c));
    await until(() => servedTip() === c, 'C is served', 150_000, 50);
    await until(() => handovers() >= 2, 'the watch follows the code it serves again', 150_000, 50);
    assert.equal(await buildsOf(c), 1, 'C is deployed exactly once');
  } finally {
    await stop();
  }
});
