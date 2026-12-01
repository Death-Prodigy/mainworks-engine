import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listen } from './helpers/http-server.js';
import { commitFiles, preflightRepo, runComplete as runCompleteCli } from './helpers/complete-preflight.js';

// GY-3638 AC-2: a stub Builder submits a head whose proof id is missing from its test title.
// complete refuses within 10 seconds naming the proof id, the item stays in build with the same
// lease and epoch, and no review or trial is requested; after the title is fixed, the same
// complete is accepted.

const proofId = 'unit:stub-builder-proof';

async function stubPlane() {
  const item = {
    id: 'id-1',
    key: 'GY-1',
    type: 'bug',
    stage: 'build',
    lease: { epoch: 1, owner: 'stub-builder' },
    submission: null as null | { epoch: number; head: string },
    criteria: [{ id: 'AC-1', text: 'Stub builder proof', proofs: [proofId] }],
  };
  const requests: { method: string; url: string; body?: any }[] = [];
  const { url, close } = await listen(async (req, res) => {
    res.on('error', () => {});
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/healthz') return send(200, {});
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const parsed = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method ?? '', url: req.url ?? '', body: parsed });
    if (req.method === 'GET' && req.url === '/api/work/GY-1') return send(200, item);
    if (req.method === 'POST' && req.url === '/api/work/id-1/submit') {
      item.stage = 'review';
      item.submission = { epoch: parsed.epoch, head: parsed.head };
      item.lease = null as any;
      return send(200, item);
    }
    return send(404, {});
  });
  return {
    url: url,
    item,
    requests,
    close: close,
  };
}

const runComplete = (url: string, root: string, head: string) =>
  runCompleteCli({ url, token: 'stub-builder-token-0123456789abcdef', root, key: 'GY-1', epoch: 1, head, timeout: 15_000, legacy: true });

test('e2e:complete-preflight-saves-a-round — complete refuses a head missing its proof id within 10s without touching lease or requesting review/trial, and accepts once the title is fixed', async () => {
  const { root, head: badHead } = await preflightRepo({
    label: 'complete-preflight-e2e',
    branch: 'graphyard/gy-1-1',
    headFiles: { 'tests/stub.test.ts': "import { test } from 'node:test';\ntest('missing the proof id', () => {});\n" },
    headMessage: 'unlabeled test',
  });

  const plane = await stubPlane();
  try {
    // 1. Submit with missing proof id -> refused within 10s, proof id named, lease/epoch intact, no submit/review/trial.
    const started = performance.now();
    const refused = await runComplete(plane.url, root, badHead);
    const elapsedMs = performance.now() - started;

    assert.equal(refused.ok, false, 'complete must refuse a head missing its proof id');
    assert.ok(elapsedMs < 10_000, `refusal took ${Math.round(elapsedMs)}ms, expected < 10000ms`);
    assert.ok(`${refused.stdout}\n${refused.stderr}`.includes(proofId), `refusal must name ${proofId}: ${refused.stderr}`);
    assert.equal(plane.item.stage, 'build', 'item stays in build');
    assert.deepEqual(plane.item.lease, { epoch: 1, owner: 'stub-builder' }, 'same lease and epoch kept');
    assert.equal(plane.item.submission, null, 'no submission recorded');
    assert.equal(plane.requests.filter(req => req.method === 'POST').length, 0, 'no submit, review, or trial requested');

    // 2. Fix the test title, commit, and run complete again -> accepted.
    const goodHead = await commitFiles(root, {
      'tests/stub.test.ts': `import { test } from 'node:test';\ntest('${proofId} — works', () => {});\n`,
    }, 'add proof id to test title\n\nAC-1 — met: proof id present');

    const accepted = await runComplete(plane.url, root, goodHead);
    assert.equal(accepted.ok, true, `complete should accept fixed head: ${accepted.ok ? '' : accepted.stderr}`);
    assert.equal(plane.item.stage, 'review', 'accepted submission moves item to review');
    assert.deepEqual(plane.item.submission, { epoch: 1, head: goodHead });
  } finally { await plane.close(); } });
