import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { readReviewLedger } from '../src/reviewer.js';
import { startReviewServe } from '../src/review-serve.js';
import { until } from './helpers/until.js';
import { useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-3662: a product review's served head survives a loop restart, so a deploy does not void
// reviews in flight. The serve command runs detached in its own unit/session, is recorded with
// the review session, keeps answering at the same address across the loop restart, and stops
// once the restarted loop adopts and finishes the review session.

const declaredPort = 4419, declaredUrl = `http://127.0.0.1:${declaredPort}/healthz`;
const fx = useProductReviewFixture('review-serve-survives-loop-restart', {
  files: { 'README.md': 'project\n' },
  headFiles: {
    'graphyard.json': JSON.stringify({ e2e: { serve: { command: 'node serve-it.mjs', url: declaredUrl, readySeconds: 30 } } }, null, 2),
    // Real app servers log each request to stdout; a serve tied to the loop's pipe dies on EPIPE once the loop exits.
    'serve-it.mjs': `import { createServer } from 'node:http';
const port = Number(process.env.GRAPHYARD_E2E_SERVE_PORT) || ${declaredPort};
const srv = createServer((request, response) => {
  console.log('served', request.method, request.url);
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end(\`<h1>candidate-marker: gy-3662 on \${port}</h1>\`);
});
srv.listen(port, '127.0.0.1', () => {
  console.log('listening', port);
});
`,
  },
  browserTool: 'bin',
  worktreeRoot: () => temporaryDirectory('review-serve-restart-checkouts'),
});

const answers = (address: string) => fetch(address, { signal: AbortSignal.timeout(2_000) }).then(response => response.ok, () => false);

test('integration:review-serve-survives-loop-restart — a product review served head survives a loop restart, posts a verdict through the restarted loop, and stops when the session ends', { timeout: 90_000 }, async () => {
  const work = await fx.insert('GY-9662', fx.head);
  const startedFile = join(fx.scratch, 'reviewer-started.json');
  const releaseFile = join(fx.scratch, 'reviewer-release');
  const loop1ReadyFile = join(fx.scratch, 'loop1-ready');
  const loop2DoneFile = join(fx.scratch, 'loop2-done.json');

  // Fake claude runtime: records the served address it was given, waits across the loop restart,
  // then fetches that same address and posts APPROVE only if the served head still answers.
  const fakeClaude = join(fx.browserBin, 'claude');
  await writeFile(fakeClaude, `#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
const prompt = process.argv.slice(2).join(' ');
const match = prompt.match(/served for this review at (http:\\/\\/127\\.0\\.0\\.1:\\d+)/);
const url = match ? match[1] : null;
writeFileSync(${JSON.stringify(startedFile)}, JSON.stringify({ url, pid: process.pid }));
while (!existsSync(${JSON.stringify(releaseFile)})) {
  await new Promise(resolve => setTimeout(resolve, 50));
}
let ok = false, body = '';
if (url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    body = await res.text();
    ok = res.ok && body.includes('candidate-marker: gy-3662');
  } catch (error) {
    body = String(error);
  }
}
if (ok) {
  console.log(JSON.stringify({ verdict: 'APPROVE', body: 'Walked ' + url + ' after restart: ' + body, findings: [] }));
} else {
  console.log(JSON.stringify({ verdict: 'COULD_NOT_RUN', body: 'The served head at ' + url + ' is not running: ' + body, findings: [] }));
}
`, { mode: 0o755 });

  // Child loop script: mode "launch" starts the product review and stays alive until SIGTERM (when it detaches runs and exits);
  // mode "adopt" starts a fresh loop process that adopts the detached review session and waits for it to settle.
  const loopScript = join(fx.scratch, 'loop-process.mts');
  await writeFile(loopScript, `import { writeFileSync } from 'node:fs';
import { launchReview, headlessReviewAdopter } from ${JSON.stringify(fileURLToPath(new URL('../src/reviewer.ts', import.meta.url)))};
import { spawnHeadless, adoptHeadlessSessions } from ${JSON.stringify(fileURLToPath(new URL('../src/headless-session.ts', import.meta.url)))};
import { detachRuns } from ${JSON.stringify(fileURLToPath(new URL('../src/runner/registry.ts', import.meta.url)))};

const mode = process.argv[2];
const payload = JSON.parse(process.argv[3]);

if (mode === 'launch') {
  const launched = await launchReview(payload.root, payload.work, 'product-claude', [], new Date().toISOString(), {
    headless: spawnHeadless,
    product: true,
  });
  writeFileSync(payload.readyFile, JSON.stringify(launched));
  const keepAlive = setInterval(() => {}, 60_000);
  process.once('SIGTERM', () => {
    clearInterval(keepAlive);
    detachRuns();
    process.exit(0);
  });
} else if (mode === 'adopt') {
  const adopted = adoptHeadlessSessions(payload.root, { review: headlessReviewAdopter(payload.root) });
  await Promise.all(adopted.map(entry => entry.settled));
  writeFileSync(payload.doneFile, JSON.stringify({ adopted: adopted.length }));
  process.exit(0);
}
`);

  const childEnv = { ...process.env, PATH: `${fx.browserBin}:${process.env.PATH ?? ''}`, NODE_TEST_CONTEXT: '1' };
  let loop1: ChildProcess | undefined, loop2: ChildProcess | undefined;
  let loop1Err = '', loop2Err = '';
  const killChild = async (child: ChildProcess | undefined) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(timer);
  };

  try {
    // 1. Loop 1 launches the product review (which starts the head's serve command and the reviewer session).
    loop1 = spawn(process.execPath, ['--import', 'tsx', loopScript, 'launch', JSON.stringify({ root: fx.root, work, readyFile: loop1ReadyFile })], {
      env: childEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    loop1.stderr!.on('data', chunk => { loop1Err += chunk; });

    await until(() => existsSync(loop1ReadyFile) && existsSync(startedFile) || loop1!.exitCode !== null, 'Loop 1 to launch review and reviewer session to start', 30_000, 50);
    assert.equal(loop1.exitCode, null, `Loop 1 exited unexpectedly: ${loop1Err}`);
    const started = JSON.parse(await readFile(startedFile, 'utf8')) as { url: string | null; pid: number };
    assert.ok(started.url, 'reviewer prompt must include the served head URL');
    const servedUrl = started.url;
    assert.equal(await answers(servedUrl), true, 'served head answers before loop restart');

    // 2. Restart the loop: SIGTERM Loop 1 and wait for it to exit.
    await killChild(loop1);

    // 3. After Loop 1 is gone, the served head must STILL answer at the exact same address across requests.
    const probe1 = await answers(servedUrl);
    const probe2 = await answers(servedUrl);
    assert.equal(probe1 && probe2, true, `served head at ${servedUrl} must still answer after loop restart (probe1=${probe1}, probe2=${probe2})`);

    // 4. Loop 2 starts fresh and adopts the in-flight review session.
    loop2 = spawn(process.execPath, ['--import', 'tsx', loopScript, 'adopt', JSON.stringify({ root: fx.root, doneFile: loop2DoneFile })], {
      env: childEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    loop2.stderr!.on('data', chunk => { loop2Err += chunk; });

    // 5. Release the reviewer session so it walks the served head after the restart and posts its verdict.
    await writeFile(releaseFile, 'go');
    await until(() => loop2!.exitCode !== null, 'Loop 2 to adopt and settle the review', 30_000, 50);
    assert.equal(loop2.exitCode, 0, `Loop 2 failed: ${loop2Err}`);
    const adopted = JSON.parse(await readFile(loop2DoneFile, 'utf8')) as { adopted: number };
    assert.equal(adopted.adopted, 1, 'Loop 2 adopted the in-flight product review session');

    // 6. The verdict is recorded on the work item and in the review ledger.
    const stored = await fx.stored(work.id);
    assert.equal(stored?.productReview?.verdict, 'approved', `expected approved product verdict, got ${JSON.stringify(stored?.productReview)}`);
    const ledger = await readReviewLedger(fx.root);
    assert.ok(ledger.reviews.some(record => record.key === work.key && record.verdict?.state === 'APPROVED'), 'review ledger recorded APPROVED verdict');

    // 7. Once the review session ends, the served head must stop answering.
    await until(async () => !(await answers(servedUrl)), 'the served head to stop after review session ended', 10_000, 50);
  } finally {
    await killChild(loop1);
    await killChild(loop2);
  }
});

test('integration:review-serve-survives-loop-restart — under systemd containment the review serve launches in its own transient scope', async () => {
  const spawned: { file: string; args: readonly string[]; detached?: boolean; stdio?: unknown }[] = [];
  const fakeSpawn = ((file: string, args: readonly string[], options: { detached?: boolean; stdio?: unknown }) => {
    spawned.push({ file, args, detached: options?.detached, stdio: options?.stdio });
    const child = Object.assign(new EventEmitter(), { pid: undefined, unref() {} });
    queueMicrotask(() => child.emit('error', new Error('stubbed spawn')));
    return child;
  }) as unknown as typeof spawn;
  await assert.rejects(
    startReviewServe({
      root: fx.root,
      id: 'scope-check',
      worktree: fx.root,
      serve: { command: 'node serve-it.mjs', url: 'http://127.0.0.1:4499/healthz', readySeconds: 5 },
      env: {},
      containment: 'systemd',
      spawn: fakeSpawn,
    }),
    /stubbed spawn/,
  );
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]!.file, 'systemd-run');
  assert.deepEqual(spawned[0]!.args.slice(0, 5), ['--user', '--scope', '--quiet', '--collect', '--unit=graphyard-run-review-serve-scope-check.scope']);
  assert.equal(spawned[0]!.detached, true);
  assert.deepEqual(spawned[0]!.stdio, ['ignore', 'ignore', 'ignore']);
});
