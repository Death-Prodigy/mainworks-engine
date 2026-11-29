import { readCredentialFile } from './master/config.js';
import type { MasterConfig } from './master/profiles.js';
import { maskContainedArgv, maskContainedEnv, type ContainedStepInput, type ContainedStepKind } from './model/contained-step.js';
import { maskSecrets } from './redaction.js';
import type { Work } from './model.js';

/** GY-4120: masks secrets on the client side before sending a failed contained step to the control plane. */
export function preparedContainedStepPayload(step: ContainedStepInput) {
  return {
    step: step.step,
    ...(step.label ? { label: step.label.slice(0, 200) } : {}),
    argv: maskContainedArgv(step.argv.slice(0, 500)),
    cwd: step.cwd.slice(0, 2000),
    env: maskContainedEnv(step.env),
    error: maskSecrets(step.error).slice(0, 4000),
    ...(step.sha !== undefined ? { sha: step.sha } : {}),
  };
}

/** GY-4120: posts a failed or could-not-run contained step to the item on the control plane (best-effort caller). */
export async function postContainedStepFailure(config: Pick<MasterConfig, 'url' | 'credentialFile'>, work: Pick<Work, 'id' | 'key'>, step: ContainedStepInput, fetcher: typeof fetch = fetch) {
  const token = await readCredentialFile(config.credentialFile);
  const response = await fetcher(`${config.url}/api/work/${encodeURIComponent(work.id)}/contained-failure`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(preparedContainedStepPayload(step)),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`The control plane refused the contained-failure record for ${work.key} (${response.status})`);
  return response.json().catch(() => ({}));
}

/** Clears a recorded contained-step failure once a later run of that step succeeds (best-effort caller). */
export async function clearContainedStepFailure(config: Pick<MasterConfig, 'url' | 'credentialFile'>, work: Pick<Work, 'id' | 'key'>, step: ContainedStepKind, fetcher: typeof fetch = fetch) {
  const token = await readCredentialFile(config.credentialFile);
  const response = await fetcher(`${config.url}/api/work/${encodeURIComponent(work.id)}/contained-failure/clear`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ step }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`The control plane refused to clear the ${step} contained-failure record for ${work.key} (${response.status})`);
  return response.json().catch(() => ({}));
}
