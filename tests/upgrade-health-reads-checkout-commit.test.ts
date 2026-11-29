import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { liveEffects, loopUnitCliCommit, runUpgrade, upgradePlan, type UpgradeInputs } from '../src/cli/upgrade.js';
import type { InstallRecord } from '../src/install/secrets.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('unit:upgrade-health-reads-checkout-commit — upgrade health compares the server commit with the loop checkout HEAD, not the release directory name', async () => {
  const home = await temporaryDirectory('upgrade-health-home');
  const repoRoot = await temporaryDirectory('upgrade-health-repo');
  const base = await temporaryDirectory('upgrade-health-releases');

  // Create a git repository with commit A, then clone/place a release directory named for commit A
  // whose checkout HEAD is commit B.
  const seed = await gitRepo({
    label: 'upgrade-health-seed',
    files: { 'bin/graphyard.mjs': '#!/usr/bin/env node\n' },
    message: 'commit A',
  });
  const commitA = seed.head;
  const releaseDir = join(base, 'cli-releases', commitA);
  const checkout = await gitRepo({
    root: releaseDir,
    files: { 'bin/graphyard.mjs': '#!/usr/bin/env node\n// commit B\n' },
    message: 'commit B',
  });
  const commitB = checkout.head;
  assert.notEqual(commitA, commitB);

  const unit = 'graphyard-master-owner-project.service';
  const unitDir = join(home, '.config', 'systemd', 'user');
  await mkdir(unitDir, { recursive: true });
  await mkdir(join(repoRoot, '.graphyard'), { recursive: true });
  await writeFile(join(repoRoot, '.graphyard', 'units.json'), JSON.stringify({ version: 1, slug: 'owner-project', master: unit, alias: false }));
  await writeFile(
    join(unitDir, unit),
    `[Unit]\nDescription=Mainworks master\n\n[Service]\nWorkingDirectory=${repoRoot}\nExecStart=${process.execPath} ${join(releaseDir, 'bin', 'graphyard.mjs')} master run\n`,
  );

  assert.equal(await loopUnitCliCommit(repoRoot, { home }), commitB, 'loopUnitCliCommit reads git rev-parse HEAD, not the directory name');

  const record = { installId: 'owner-project', repository: 'owner/project', provider: 'compose', baseBranch: 'main', reviewPolicy: 'agent', principals: [] } as unknown as InstallRecord;
  const targetVersion = `unreleased ${commitB.slice(0, 12)}`;
  const inputs: UpgradeInputs = {
    cliRoot: releaseDir,
    repoRoot,
    current: { version: `unreleased ${commitA.slice(0, 12)}`, revision: commitA, released: false },
    target: { version: targetVersion, revision: commitB, schema: 46 },
    databaseSchema: 46,
    install: record,
    url: 'http://127.0.0.1:4310',
    backupFile: join(home, 'backup.json'),
    cliChanges: [],
  };
  const plan = upgradePlan(inputs);
  const healthOnly = { ...plan, steps: plan.steps.filter(step => step.id === 'health') };
  const recordFile = join(home, 'upgrade.json');
  const serverAt = (commit: string) => async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, healthy: true, version: targetVersion, commit }),
  });

  // Server at B matches the checkout HEAD (B) even though the release directory is named for A.
  const matching = await runUpgrade(healthOnly, liveEffects(inputs, recordFile, serverAt(commitB), { host: { home } }));
  assert.deepEqual(matching, { ok: true, steps: ['health'] }, 'health step passes when server commit matches checkout HEAD B');

  // Server at A mismatches the checkout HEAD (B) and fails naming B.
  const mismatched = await runUpgrade(healthOnly, liveEffects(inputs, recordFile, serverAt(commitA), { host: { home } }));
  assert.equal(mismatched.ok, false, 'health step fails when server commit is A while checkout HEAD is B');
  if (!mismatched.ok) {
    assert.equal(mismatched.failed, 'health');
    assert.match(mismatched.error, new RegExp(commitB.slice(0, 12)));
    assert.match(mismatched.error, new RegExp(commitA.slice(0, 12)));
  }
});
