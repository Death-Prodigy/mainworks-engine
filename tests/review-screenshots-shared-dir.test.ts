import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launchReview } from '../src/reviewer.js';
import { ReviewPostRefusal, screenshotUploads } from '../src/review-post.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { now, productReviewCoordinatorToken, runGit, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-3590: a headless product reviewer's sandbox keeps its own /tmp and home, so a screenshot saved
// there cannot be read by the launcher posting its verdict. Each such session is named one
// screenshot directory both sides see; a bare "Screenshot: NAME" resolves against it.

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC', 'base64');
const fx = useProductReviewFixture('review-screenshots-shared-dir', {
  files: { 'README.md': 'Named spec file.\n' },
  headFiles: { 'page.html': '<h1>Settings</h1>\n' },
  proof: 'e2e:settings',
  criterionText: 'The settings page shows its title',
  file: 'page.html',
  fileStatus: 'added',
  worktreeRoot: 'graphyard',
});

/**
 * A sandboxed runtime double: it saves its screenshot in the directory its request names — or, with
 * none named, in its own working directory, as agy and opencode saved under their private /tmp — and
 * lists it by bare file name.
 */
function sandboxedReviewer() {
  const runs: string[] = [];
  const exec: HeadlessExec = async (_command, args, options) => {
    const prompt = args.at(-1)!;
    runs.push(prompt);
    const named = /save each screenshot in (\S+?) —/i.exec(prompt)?.[1];
    const directory = named ?? join(options.cwd, 'private-tmp');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'settings.png'), png);
    return `{"verdict": "APPROVE", "body": "Product reviewed head ${fx.head} against base ${fx.base}. AC-1 met.\\nScreenshot: settings.png", "findings": []}`;
  };
  return { exec, runs };
}

test('integration:review-screenshots-shared-dir — a screenshot saved in the directory the request names posts with the verdict; an unreadable path outside it is still refused', async () => {
  const work = await fx.insert('GY-9590', fx.head);
  const fake = sandboxedReviewer();
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runGit, headless: fake.exec, product: true });
  const record = await fx.settledRecord(launched.review);
  assert.doesNotMatch(record.resolution ?? '', /cannot be read/, 'the launcher reads the screenshot the sandboxed session saved');
  assert.equal(record.verdict?.state, 'APPROVED', record.resolution);
  assert.match(fake.runs[0]!, /Screenshot: NAME/, 'the request asks for the bare file name');
  const reviewed = await fx.stored(work.id);
  assert.equal(reviewed.productReview?.verdict, 'approved');
  assert.deepEqual(reviewed.productReview?.screenshots, ['settings.png'], 'the verdict carries the uploaded image');
  // A path outside that directory that cannot be read is refused with the existing message.
  await assert.rejects(screenshotUploads('Screenshot: /tmp/opencode/nowhere-9590/shot.png', undefined, join(launched.checkout!, 'screenshots')), (error: Error) =>
    error instanceof ReviewPostRefusal && error.message === 'Screenshot /tmp/opencode/nowhere-9590/shot.png cannot be read; name the file you saved, by its path');
});

test('e2e:review-screenshots-shared-dir — a product review of a UI change ends with a posted verdict whose screenshots show on the item page', async () => {
  const work = await fx.insert('GY-9591', fx.head);
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runGit, headless: sandboxedReviewer().exec, product: true });
  const record = await fx.settledRecord(launched.review);
  assert.equal(record.verdict?.state, 'APPROVED', record.resolution);
  const reviewed = await fx.stored(work.id);
  assert.deepEqual(reviewed.productReview?.screenshots, ['settings.png']);
  // The item page's product-review panel reads each screenshot from this route.
  const served = await fetch(`${fx.url}/api/work/${work.id}/product-review/screenshots/settings.png`, { headers: { Authorization: `Bearer ${productReviewCoordinatorToken}` } });
  assert.deepEqual([served.status, served.headers.get('content-type')], [200, 'image/png']);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), png, 'the item page shows exactly the image the reviewer saved');
});
