import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { headlessReviewAnswer, reviewPrompt, reviewRetryPrompt, reviewRoundSection } from '../src/reviewer.js';

const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

test('unit:reviewer-size — src/reviewer.ts shrinks by at least 40 lines while keeping prompt text byte-identical (GY-4581)', () => {
  const binding = { key: 'GY-4581', pr: 12, sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), policyRevision: 3 };
  const cfg = { repository: 'acme/app', cliPath: '/opt/mainworks/bin/graphyard.mjs' };
  const checkout = { directory: '/var/lib/mainworks/review-1', worktree: '/var/lib/mainworks/review-1/checkout' };
  const criteria = [{ id: 'AC-1', text: 'Shrink reviewer.ts by at least 40 lines', proofs: ['e2e:smoke'] }];
  const historyWithFindings = { previousHead: 'c'.repeat(40), changesRequested: 1, earlierFindings: ['src/reviewer.ts:10 — fix'] };
  const historyPlain = { previousHead: 'c'.repeat(40), changesRequested: 1 };

  const outputs = [
    reviewPrompt(cfg, binding, checkout, undefined, criteria, historyPlain, ['src/reviewer.ts', 'web/app.tsx']),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, historyWithFindings, ['src/reviewer.ts'], null, null, null, { head: binding.sha, baseTip: binding.baseSha }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, ['src/reviewer.ts'], null, null, null, { head: binding.sha, baseTip: binding.baseSha, postMerge: { mergeSha: binding.sha } }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, ['src/reviewer.ts'], null, null, null, { head: binding.sha, baseTip: binding.baseSha, answer: headlessReviewAnswer(binding.key) }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, null, null, null, null, { head: binding.sha, baseTip: binding.baseSha, product: true, previewUrl: 'http://127.0.0.1:4100/' }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, null, null, null, null, { head: binding.sha, baseTip: binding.baseSha, product: true, servedUrl: 'http://127.0.0.1:4200/', answer: headlessReviewAnswer(binding.key, true, '/var/lib/mainworks/shots') }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, null, null, null, null, { head: binding.sha, baseTip: binding.baseSha, product: true, noApp: true }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, null, null, null, null, { head: binding.sha, baseTip: binding.baseSha, product: true }),
    headlessReviewAnswer(binding.key, true),
    reviewRetryPrompt(cfg.repository, { ...binding, checkout: checkout.directory, mode: 'control-plane', reviewRound: historyWithFindings }, criteria, cfg.cliPath),
    reviewRoundSection(binding.sha, historyWithFindings),
    reviewRoundSection(binding.sha, historyPlain),
  ];

  // Record exact SHA-256 digests of the baseline prompts so refactoring cannot alter a single byte.
  const actualDigests = outputs.map(sha);
  const expectedDigests = [
    '51034b4727555c928e4b3c6e35fc8d1c4647914382023178df4a4d99966611fd',
    '5ca122557a32899deab7eab35cede0997bf5a039273b636cd62c03d87d863946',
    'b7313b3c2b740b0dbbe1d47c0f4b311af89dd8d362c9bbaf233c9fe166b8f407',
    'fabc5eba0011f219947e9f104d133d1d99c4c38f4403f81e86addccb2e1ec28d',
    '1333a03282de6b1b67303fdfa8181e46a1f2a91a23701a4ced541133ac634c1f',
    'e6905b6bdbba3f915dbd6144be7549594de1d9f55d0ee5c77afb3e933cedda4b',
    '7a37968ebec6aa166049e50d43e6deb574ad52508baa2fb8068bf9a054d35563',
    'eb66e97eacd204a67395c918761460914aee634b014e1c2acf9338e39ad91190',
    '11701b31b4e879f49ce1721333289cb97e67da640a6f3d8cf46bb8b4c575f43e',
    '98928abfd6c1f626729329723170fe94004eafed036fac8a73bcbcb2ed2fda0e',
    '15fa6ed3e130551dd2c3aa18e5a101f3c8e6de0c1881e8343d09eeb89fbd779b',
    '334a3f41516c3a4436ecd18113c8d757498b5d416ca1611cd208f71e3d563838',
  ];
  assert.deepEqual(actualDigests, expectedDigests);

  const lines = readFileSync('src/reviewer.ts', 'utf8').split('\n').length - 1;
  assert.ok(lines <= 1038, `src/reviewer.ts has ${lines} lines; expected at most 1038 (at least 40 lines removed from 1,078)`);
});
