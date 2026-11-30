import { execFileSync } from 'node:child_process';
import { defineCommands } from './registry.js';
import { setting } from '../setting.js';
import { investigatorReadOnlyArgs, runInvestigator, type InvestigatorCandidate } from '../investigator.js';

/**
 * GY-3530 / GY-4033 / GY-4206 / GY-4336: one throwaway read-only investigator on the item head.
 * When a host coordinator is polling the control plane, `ask` delegates to it so the investigator
 * runs outside a Builder's bwrap confinement with the investigator account's own login home and a
 * writable run directory; otherwise it runs locally with the same environment setup.
 */
function resolveAskHead(head: string): string {
  if (head !== 'HEAD') return head;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() || head;
  } catch {
    return head;
  }
}

export const askCommands = defineCommands([{
  name: 'ask',
  scope: 'work',
  help: ['  ask GY-N QUESTION            One read-only investigator answers on the item head; the answer is noted on the item'],
  async run({ args, api, print, individualHostId }, work) {
    const question = args.join(' ').trim();
    if (!question) throw new Error('Use ask GY-N QUESTION');
    const head: string = work.candidate?.sha ?? work.workspaces?.at(-1)?.branch ?? 'HEAD';
    const explicitKind = setting('ASK_RUNTIME') ?? null;
    const bound = Number(setting('ASK_TIMEOUT_SECONDS') ?? 600);
    if (explicitKind && !(explicitKind in investigatorReadOnlyArgs)) {
      throw new Error(`GRAPHYARD_ASK_RUNTIME must be one of ${Object.keys(investigatorReadOnlyArgs).join(', ')}`);
    }
    const host = individualHostId();

    const delegated = await api(`work/${encodeURIComponent(work.id)}/ask`, {
      question,
      head: resolveAskHead(head),
      host,
      ...(explicitKind ? { explicitKind } : {}),
      ...(Number.isFinite(bound) && bound > 0 ? { boundSeconds: Math.round(bound) } : {}),
    }).catch((error: Error & { status?: number }) => (error?.status === 404 ? { delegated: false } : Promise.reject(error)));
    if (delegated?.delegated) {
      const { delegated: _ignored, ...recorded } = delegated;
      return print(recorded);
    }

    let registryError: string | null = null;
    const registered: InvestigatorCandidate[] = await api(`agent-registry/investigator?host=${encodeURIComponent(host)}`)
      .then((body: any) => Array.isArray(body?.candidates) ? body.candidates : [])
      .catch((error: unknown) => {
        registryError = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
        return [];
      });
    const note = await runInvestigator({
      work: { key: work.key, title: work.title },
      head,
      question,
      candidates: registered,
      registryError,
      explicitKind,
      boundSeconds: bound,
    });
    return print(await api(`work/${encodeURIComponent(work.id)}/note`, { question, head, ...note }));
  },
}]);
