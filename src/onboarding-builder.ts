// Concern: the real Builder of the daily scratch onboarding run (GY-4215, GY-4291). One worker-role account,
// chosen as any Builder launch is, runs its runtime's one-task form once in the scratch checkout on
// the run's small function-and-test item; src/onboarding-scratch.ts runs the merge trial and merges it.
import { credentialMaskFor } from './master/confinement.js';
import { accountLaunch, onSelectedSession, selectAccount } from './master/environments.js';
import { runtimeLoginHomes, type MasterConfig } from './master/profiles.js';
import { defaultHeadlessExec, headlessRunMs, startHeadlessWorker, type HeadlessExec } from './headless-session.js';

/** Implements `request` in the checkout `repo`; throws naming why the run failed. */
export type OnboardingBuilder = (repo: string, request: string) => Promise<void>;

export function realBuilder(root: string, config: MasterConfig, deps: { select?: typeof selectAccount; headless?: HeadlessExec } = {}): OnboardingBuilder {
  return async (repo, request) => {
    const selected = await (deps.select ?? selectAccount)(config, 'worker', { name: 'onboarding-builder', principal: 'onboarding-builder' });
    if (!selected.account) throw new Error('No Builder account is available');
    const ended = await onSelectedSession(selected, 'onboarding Builder launch failed', async () => {
      const launch = accountLaunch({ kind: selected.account?.kind, approvals: 'auto', agentArgs: [], environment: {} }, selected.account, { headless: true, repositoryRoot: repo });
      let settle!: (ended: { output: string; ok: boolean }) => void;
      const done = new Promise<{ output: string; ok: boolean }>(resolve => { settle = resolve; });
      const started = await startHeadlessWorker({ name: 'onboarding-builder', work: 'onboarding', subject: 'Scratch onboarding: function and unit test', epoch: 1, principal: 'onboarding-builder', account: launch.account,
        ...(launch.loginHome ? { loginHome: { ...launch.loginHome, cliPath: config.cliPath } } : {}),
        kind: launch.kind!, args: launch.args, contract: launch.contract, credentialMask: credentialMaskFor(config, { runtimeHomes: runtimeLoginHomes(launch.environment, launch.contract?.homeVariable, launch.kind) }),
        directory: repo, supervisor: [], environment: launch.environment, prompt: request, root, exec: deps.headless ?? defaultHeadlessExec(), timeoutMs: headlessRunMs, settle: async result => settle(result) });
      return started.ended ?? await done;
    });
    await selected.release?.('the onboarding Builder run ended').catch(() => false);
    if (!ended.ok) throw new Error(`The Builder run failed: ${ended.output.trim().split('\n').at(-1)?.slice(0, 300) || 'no output'}`);
  };
}
