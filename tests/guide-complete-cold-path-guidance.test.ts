import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { guideText } from '../src/guide.js';

const root = fileURLToPath(new URL('..', import.meta.url));

test('unit:guide-complete-cold-path-guidance — guide complete instructs builders to keep clean-start steps and run cold-start fallback paths before submitting', () => {
  const cliOutput = execFileSync(process.execPath, ['bin/graphyard.mjs', 'guide', 'complete'], { cwd: root, encoding: 'utf8' });
  assert.equal(cliOutput.trim(), guideText('complete').trim());
  assert.match(cliOutput, /clean-start product steps/i);
  assert.match(cliOutput, /cold-start fallback path/i);
  assert.match(cliOutput, /fresh worktree without `dist\/`/);
});
