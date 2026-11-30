// GY-4336: host-loop pump that runs read-only investigators outside Builder bwrap confinement,
// using each investigator account's own login home and a writable run directory.
import { runInvestigator } from '../investigator.js';
import type { InvestigatorAskJob } from '../server/investigator-ask-queue.js';

export function investigatorAskPump(
  root: string,
  host: () => string,
  mutate: (path: string, body: unknown) => Promise<any>,
  run = runInvestigator,
) {
  let started: Promise<unknown> | undefined;
  return async () => {
    await (started ??= mutate('investigator-asks/restart', { host: host() }).catch(error => {
      started = undefined;
      throw error;
    }));
    const jobs: InvestigatorAskJob[] = await mutate('investigator-asks/take', { host: host() });
    for (const job of jobs) {
      void (async () => {
        let note;
        try {
          note = await run({
            work: job.work,
            head: job.head,
            question: job.question,
            candidates: job.candidates,
            explicitKind: job.explicitKind,
            boundSeconds: job.boundSeconds,
            repoDir: root,
          });
        } catch (error) {
          const text = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
          note = { failure: `The investigator could not run on host ${job.host}: ${text}`.slice(0, 2000) };
        }
        await mutate('investigator-asks/finish', { id: job.id, note });
      })().catch(error => console.error('Investigator ask delivery failed:', error));
    }
  };
}
