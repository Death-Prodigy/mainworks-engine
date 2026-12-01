// GY-4553: shared relay completion retains failure details and announced output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectProvider, relaySubscriptionLogin } from '../src/fleet.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

for (const ending of ['exit', 'cancel', 'timeout'] as const) {
  test(`fleet login relay preserves output on ${ending}`, async () => {
    const home = await temporaryDirectory(`fleet-relay-${ending}`);
    let announced = false;
    const script = `console.log('https://example.test/login code: ABCD-1234'); ${ending === 'exit' ? "console.error('Sign-in rejected'); process.exit(3);" : 'setInterval(() => {}, 1000);'}`;
    const result = await relaySubscriptionLogin(connectProvider('chatgpt')!, home, {
      login: { command: process.execPath, args: ['-e', script] }, pollMs: 10, loginTimeoutMs: 1000,
      onPrinted: () => { announced = true; }, isCancelled: async () => ending === 'cancel' && announced,
    });
    assert.equal(result.url, 'https://example.test/login');
    assert.equal(result.code, 'ABCD-1234');
    assert.equal(result.loggedIn, false);
    if (ending === 'exit') assert.match(result.error!, /exited 3 before the login file appeared: Sign-in rejected$/);
    if (ending === 'cancel') assert.equal(result.error, 'The connect was cancelled');
    if (ending === 'timeout') assert.match(result.error!, /did not finish within 1s and was stopped$/);
  });
}
