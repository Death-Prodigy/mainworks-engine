// GY-3874: one shard of the daily e2e catalog on a test machine. The host shim runs it in the trial
// image over the commit's checkout: it reads the case files the shard holds from LIST, runs them as a
// trial runs its bound cases, and writes one JSON line per case to RECORDS for the coordinator.
// Usage: node --import tsx scripts/e2e-shard.mjs LIST RECORDS BUDGET_MS [screenshots]
// GY-4002: a merge trial's shard passes `screenshots` to keep each case's last screenshot; a shard that
// cannot make its worktree or build marks its cases host failures, so a trial runs them on the coordinator.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runTrialE2eCases } from '../src/merge-writer/e2e-trial.ts';
import { npmCiEnvironment } from '../src/cli/test-isolation.ts';
import { buildArgv, buildStepFailure, declaredBuildArgv, installArgv, packageManager } from '../src/package-manager.ts';

const [list, records, budget, keep] = process.argv.slice(2), written = resolve(records);
const proofs = readFileSync(resolve(list), 'utf8').split('\n').map(line => line.match(/^e2e\/cases\/(.+)\.json$/)?.[1]).filter(Boolean).map(id => `e2e:${id}`);
const mergeSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
writeFileSync(written, '');
// GY-3974: a test machine runs several catalog shards over one clone at once, and a shard serves the head from
// where it works (scripts/e2e-serve.mjs writes its seed file into the checkout, GY-3666), so each works in its
// own checkout of the commit: its own files and index, the clone's objects and packages.
// GY-4114: a repository borrowing the clone's objects, not a worktree: git lists the clone's worktrees while it
// adds one, so two shards adding at once failed reading the other's half-written .git/worktrees entry.
// GY-4105, GY-4111: the checkout sits in the shard's run directory beside the clone on the host's disk:
// the container's /tmp (and HOME=/tmp) is a tmpfs, where Mainworks refuses a managed worktree root (GY-88).
const checkout = process.cwd(), scratch = mkdtempSync(join(dirname(checkout), 'e2e-shard-')), worktree = join(scratch, 'checkout');
const git = args => execFileSync('git', args, { stdio: 'pipe' });
/** The shard ends with its checkout, as a trial does, leaving the clone as the shim made it. */
const finish = code => {
  try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  process.exit(code);
};
/** Every case of the shard fails with one step when its worktree or build fails, so the day's filing names why. */
const refuse = (step, error) => {
  const { failingStep, output } = buildStepFailure(step, error);
  for (const proof of proofs) appendFileSync(written, `${JSON.stringify({ proof, case: proof.slice(4), executed: 0, failed: 1, failingStep, ...(output.length ? { output } : {}), hostFailure: true })}\n`);
  finish(1);
};
try {
  git(['init', '-q', worktree]);
  const objects = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], { encoding: 'utf8' }).trim();
  writeFileSync(join(worktree, '.git', 'objects', 'info', 'alternates'), `${objects}\n`);
  git(['-C', worktree, 'checkout', '-q', '--detach', mergeSha]);
  process.chdir(worktree);
} catch (error) { refuse(`the shard's worktree of ${mergeSha.slice(0, 12)}`, error); }
// GY-3968: the shard's checkout is a fresh clone, so install and build it first as a trial does:
// a pnpm/turbo project has no pre-installed warm node_modules (GY-4370), and a served dashboard needs dist/.
// GY-4247: run the build graphyard.json declares when one is declared, falling back to today's build otherwise.
const hasPackage = existsSync('package.json');
const manager = hasPackage ? packageManager(worktree) : { name: 'npm' };
if (manager.name === 'npm' && existsSync(join(checkout, 'node_modules'))) {
  try { symlinkSync(join(checkout, 'node_modules'), join(worktree, 'node_modules')); }
  catch (error) { refuse(`the shard's worktree of ${mergeSha.slice(0, 12)}`, error); }
}
if (hasPackage && (manager.name === 'pnpm' || (!existsSync(join(worktree, 'node_modules')) && existsSync(join(worktree, 'package-lock.json'))))) {
  const install = installArgv(manager);
  try { execFileSync(install[0], install.slice(1), { stdio: 'pipe', maxBuffer: 64 << 20, env: npmCiEnvironment(process.env) }); }
  catch (error) { refuse(`the install step ${install.join(' ')}`, error); }
}
const scripts = hasPackage ? JSON.parse(readFileSync('package.json', 'utf8')).scripts : undefined;
const declaredBuild = declaredBuildArgv(worktree, manager);
const build = declaredBuild ?? (scripts?.build || (manager.name === 'pnpm' && manager.workspace) ? buildArgv(manager, null) : null);
if (build) {
  try { execFileSync(build[0], build.slice(1), { stdio: 'pipe', maxBuffer: 64 << 20 }); }
  catch (error) { refuse(`the build step ${build.join(' ')}`, error); }
}
const cases = await runTrialE2eCases({ worktree, mergeSha, proofs, env: { ...process.env }, scratch,
  budgetMs: Number(budget), holds: async path => existsSync(join(worktree, path)), log: line => console.log(line) });
for (const entry of cases) appendFileSync(written, `${JSON.stringify(keep === 'screenshots' ? entry : { ...entry, screenshot: undefined })}\n`);
finish(cases.some(entry => entry.failed > 0 || entry.missing || entry.executed === 0) ? 1 : 0);
