import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deployEnvFile, deployLines, deployProject, deployProblem } from '../src/deploy-commands.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-4116: after the release check verifies a main commit, the loop runs deploy.uat, then the UAT
// e2e cases, then deploy.production, with GRAPHYARD_CANDIDATE_SHA and the install's deploy.env.
const sha = 'a'.repeat(40), secret = 'hunter2-very-secret';

async function project(uat: string, production: string, env = `DEPLOY_TOKEN=${secret}\n`) {
  const root = await temporaryDirectory('command-adapter-deploys'), install = await temporaryDirectory('command-adapter-install');
  await writeFile(join(root, 'graphyard.json'), JSON.stringify({ delivery: { deploy: { adapter: 'command', uat, production } } }));
  if (env !== '') { await writeFile(deployEnvFile(install), env); await chmod(deployEnvFile(install), 0o600); }
  return { root, install, log: join(root, 'deploys.log') };
}
const fake = (stage: string, exit = 0) => `echo "${stage} $GRAPHYARD_CANDIDATE_SHA $DEPLOY_TOKEN" >> deploys.log; echo "deploying with $DEPLOY_TOKEN"; exit ${exit}`;

test('integration:command-adapter-runs-both-deploy-commands-in-order — a verified commit runs UAT with its SHA and env, then production', async () => {
  const { root, install, log } = await project(fake('uat'), fake('production'));
  const attempt = await deployProject(root, install, sha);
  assert.equal(attempt.problem, null);
  assert.deepEqual(await readFile(log, 'utf8'), `uat ${sha} ${secret}\nproduction ${sha} ${secret}\n`);
  assert.deepEqual(attempt.runs.map(run => [run.stage, run.commit, run.exitCode]), [['uat', sha, 0], ['production', sha, 0]]);
  for (const run of attempt.runs) assert.ok(run.startedAt <= run.endedAt);
  assert.deepEqual(attempt.runs[0]!.tail, ['deploying with ***']);
  assert.ok(!JSON.stringify(attempt).includes(secret), 'no record holds the secret');
  assert.match(deployLines(attempt).join('\n'), /^UAT deploy of aaaaaaaaaaaa: done, \S+ to \S+\nProduction deploy of aaaaaaaaaaaa: done, \S+ to \S+$/);
});

test('integration:command-adapter-runs-both-deploy-commands-in-order — a failing UAT run never reaches production', async () => {
  const { root, install, log } = await project(fake('uat', 3), fake('production'));
  const attempt = await deployProject(root, install, sha);
  assert.equal(await readFile(log, 'utf8'), `uat ${sha} ${secret}\n`);
  assert.deepEqual(attempt.runs.map(run => [run.stage, run.exitCode]), [['uat', 3]]);
  assert.ok(!JSON.stringify(attempt).includes(secret));
  assert.match(deployLines(attempt)[0]!, /failed \(exit 3\)/);
});

test('integration:command-adapter-runs-both-deploy-commands-in-order — a missing command or env file runs nothing and names what to add', async () => {
  const missingEnv = await project(fake('uat'), fake('production'), '');
  const attempt = await deployProject(missingEnv.root, missingEnv.install, sha);
  assert.deepEqual(attempt.runs, []);
  assert.equal(attempt.problem, `Add ${deployEnvFile(missingEnv.install)} (mode 0600) with the variables the deploy commands need.`);
  assert.match(deployProblem({ uat: null, production: 'x' }, 'f')!, /^Add delivery\.deploy\.uat to graphyard\.json/);
  assert.match(deployProblem({ uat: 'x', production: null }, 'f')!, /^Add delivery\.deploy\.production to graphyard\.json/);
});
