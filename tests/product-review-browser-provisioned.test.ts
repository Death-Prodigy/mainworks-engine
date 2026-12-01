import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { patchEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { loadMasterConfig } from '../src/master/config.js';
import type { Work } from '../src/model.js';
import { reconcileAutoDispatch } from '../src/model-boundary/dispatch.js';
import { standingVerdict } from '../src/daemon/rework.js';
import { headlessInventory } from '../src/session-inventory.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { runDispatchTick } from '../src/dispatch/tick.js';
import { emptyDispatchCursor } from '../src/dispatch/cursor.js';
import { dispatchEffects } from '../src/dispatch/effects.js';
import { masterStatusReport } from '../src/cli/master-status.js';
import { until } from './helpers/until.js';
import { apiOk } from './helpers/api.js';
import {
  now, productReviewCoordinatorToken, productReviewLauncher, runGitOrNode, useProductReviewFixture,
} from './helpers/product-review-fixture.js';

// GY-3370: a host without the browser tool is set up for product reviews. When a feature item
// reaches product review and agent-browser is absent, the loop installs it once into the install's
// tool directory, the reviewer launch finds it on its PATH and the review runs; items reaching
// review together share one install. A failing installer keeps the item in review with no rework
// and raises one attention line naming the installer's error. Doctor reports it missing, then present.

let installs: string;
let restoreEnv: (() => void) | undefined;

const fx = useProductReviewFixture('product-review-browser-provisioned', {
  files: { 'README.md': 'Base.\n' },
  concurrency: 4,
  browserTool: false,
  proof: 'e2e:product-review-browser-provisioned',
  file: 'feature.ts',
  fileStatus: 'added',
  async worktreeRoot() {
    await mkdir(join(process.cwd(), '.graphyard'), { recursive: true });
    return temporaryDirectory('browser-provisioned-checkouts', join(process.cwd(), '.graphyard'));
  },
  async setup({ root, commit }) {
    await writeFile(join(root, 'feature.ts'), 'export const feature = 1;\n');
    const head = commit('head');
    // The stubbed installer: an `npm` that counts its runs and, unless told to fail, leaves an
    // executable agent-browser in the --prefix it is given. No directory of the host PATH that
    // already holds agent-browser stays: this host lacks the tool.
    const stubBin = await temporaryDirectory('browser-provisioned-stub');
    installs = join(stubBin, 'installs.log');
    await writeFile(join(stubBin, 'npm'), `#!/bin/sh
echo "$@" >> ${installs}
if [ -n "$STUB_NPM_FAIL" ]; then echo "npm ERR! 404 Not Found - GET https://registry.npmjs.org/agent-browser - stub registry unreachable" >&2; exit 1; fi
while [ $# -gt 0 ]; do [ "$1" = --prefix ] && prefix="$2"; shift; done
mkdir -p "$prefix/node_modules/.bin"
printf '#!/bin/sh\\necho agent-browser 0.43.0\\n' > "$prefix/node_modules/.bin/agent-browser"
chmod 755 "$prefix/node_modules/.bin/agent-browser"
`, { mode: 0o755 });
    const hostPath = (process.env.PATH ?? '').split(delimiter).filter(directory => directory && !existsSync(join(directory, 'agent-browser')));
    restoreEnv = patchEnv({ PATH: [stubBin, ...hostPath].join(delimiter), XDG_DATA_HOME: undefined });
    return { head };
  },
});
after(() => restoreEnv?.());

async function insert(key: string) {
  const work = fx.item(key, fx.commits.head, { postMergeReview: 'owed' });
  // The item has reached product review: the loop's reconcile opens the product request.
  reconcileAutoDispatch(work, [work], new Date());
  assert.equal(work.autoDispatch?.product?.state, 'requested', 'the feature owes a product review');
  return fx.insert(work);
}
const approve = () => `Walked it.\n{"verdict": "APPROVE", "body": "Product reviewed head ${fx.commits.head} against base ${fx.base}. AC-1 met.", "findings": []}`;
function runtime() {
  const runs: { env: Record<string, string> }[] = [];
  const exec: HeadlessExec = async (_command, _args, options) => { runs.push({ env: options.env }); return approve(); };
  return { exec, runs };
}
/** One loop dispatch cycle over these items. */
async function cycle(items: Work[], exec: HeadlessExec) {
  const config = await loadMasterConfig(fx.root);
  const effects = dispatchEffects(fx.root, config, {
    snapshot: async () => ({ work: await Promise.all(items.map(item => fx.stored(item.id))), now: now() }),
    mutate: (path: string, body: unknown) => apiOk(fx.url, productReviewCoordinatorToken, path, { body }),
    run: runGitOrNode, headless: exec,
  });
  effects.inventory = async () => headlessInventory();
  return runDispatchTick(config, emptyDispatchCursor(config), effects);
}
const doctor = async () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GRAPHYARD_')) delete env[key];
  env.GRAPHYARD_URL = 'http://127.0.0.1:9';
  const { stdout } = await promisify(execFile)(process.execPath, [productReviewLauncher, 'doctor'], { cwd: fx.root, env });
  return JSON.parse(stdout).browserTool as { present: boolean; path: string | null; install?: string };
};
const installRuns = async () => (await readFile(installs, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;

test('e2e:product-review-browser-provisioned — on a host without the browser tool the loop installs it once and the product reviews run', async t => {
  patchEnv({ HOME: await temporaryDirectory('browser-provisioned-home') }, t);
  const before = await doctor();
  assert.equal(before.present, false, 'doctor reports the tool missing');
  assert.match(before.install!, /npm install --prefix \S+ --no-save agent-browser@0\.43\.0 && \S+agent-browser install/, 'doctor names the one command that installs it');
  // Two feature items reach product review together.
  const [first, second] = [await insert('GY-9601'), await insert('GY-9602')];
  const fake = runtime();
  await cycle([first, second], fake.exec);
  await until(async () => (await fx.stored(first.id)).productReview?.verdict === 'approved' && (await fx.stored(second.id)).productReview?.verdict === 'approved', 'both product reviews to settle', 10_000, 25);
  assert.equal(await installRuns(), 1, 'two items reaching review together trigger one install');
  assert.equal(fake.runs.length, 2, 'both reviewers ran in the same cycle as the install');
  const toolBin = join(process.env.HOME!, '.local/share/graphyard/tools/node_modules/.bin');
  for (const child of fake.runs) assert.ok(child.env.PATH!.split(':').includes(toolBin), 'the reviewer launch finds the installed tool on its PATH');
  const after = await doctor();
  assert.equal(after.present, true, 'doctor reports the tool present');
  assert.equal(after.path, join(toolBin, 'agent-browser'));
  // Later reviews reuse it: nothing reinstalls.
  const third = await insert('GY-9603');
  await cycle([third], fake.exec);
  await until(async () => (await fx.stored(third.id)).productReview?.verdict === 'approved', 'the next review to settle', 10_000, 25);
  assert.equal(await installRuns(), 1, 'the tool is installed once');
});

test('e2e:product-review-browser-provisioned — a failing installer keeps the item in review with no rework and one attention line naming its error', async t => {
  patchEnv({ HOME: await temporaryDirectory('browser-provisioned-failing-home'), STUB_NPM_FAIL: '1' }, t);
  const runsBefore = await installRuns();
  const item = await insert('GY-9604');
  const fake = runtime();
  await cycle([item], fake.exec);
  await until(async () => (await fx.stored(item.id)).productReview?.verdict === 'could-not-run', 'the could-not-run record', 10_000, 25);
  // The next cycle does not rerun the failed install.
  await cycle([item], fake.exec);
  assert.equal(await installRuns() - runsBefore, 1, 'the failed install ran once');
  assert.equal(fake.runs.length, 0, 'no reviewer started without the tool');
  const stuck = await fx.stored(item.id);
  assert.equal(stuck.stage, 'review', 'the item stays in review');
  assert.equal(stuck.reworkRequested, false, 'no rework');
  assert.equal(stuck.pipeline?.reworkRounds, 0);
  assert.equal(standingVerdict(stuck), null, 'nothing sends the head back to a worker');
  assert.match(stuck.productReview!.findings, /npm ERR! 404 Not Found/);
  const report = await masterStatusReport(fx.root, await loadMasterConfig(fx.root), async () => ({ work: [stuck], now: now() }), async () => `${fx.base}\n`);
  const lines = report.attention.filter((entry: { text: string }) => /npm ERR! 404 Not Found/.test(entry.text));
  assert.equal(lines.length, 1, JSON.stringify(report.attention));
  assert.equal(lines[0]!.subject, item.key);
  assert.match(lines[0]!.text, /installing agent-browser@0\.43\.0 failed: npm ERR! 404 Not Found/);
});
