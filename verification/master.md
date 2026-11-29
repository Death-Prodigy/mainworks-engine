Paths: src/master/**, src/master.ts, src/daemon/**, src/reviewer.ts

## Tests

- `tests/dispatch-collision.test.ts`, `tests/dispatch-overlap.test.ts`: dispatch.
- `tests/headless-workers.test.ts`: headless workers, limit handoff, run logs.
- `tests/launch-prompt-delivery.test.ts`, `tests/project-memory.test.ts`: session requests.
- `tests/master.test.ts`, `tests/master-daemon.test.ts`, `tests/managed-worktree-root.test.ts`.
- `tests/reviewer-session-release.test.ts`, `tests/review-verdict.test.ts`: review launch/settlement, no App credentials.
- `tests/lost-review-session-relaunched.test.ts`: a headless reviewer that stops without a verdict is lost and relaunched on another profile next cycle.
- `tests/reviews-run-on-a-build-machine.test.ts`: reviews on a host with session room, else here.
- `tests/master-config-retired-keys.test.ts`: legacy `githubAppId`/`mergeMethod` configs load without App IDs.
- `tests/rework-review-findings.test.ts`: CHANGES_REQUESTED carries BLOCKING findings into `lastRework` and worker brief.
- `tests/five-step-cycle.test.ts`: snapshot, close, dispatch, merge writer, persist.
- `tests/trial-merge.test.ts`: failed trials trigger candidate rework without base-break refresh waits.
- `tests/deploy-unit.test.ts`: graphyard-deploy.service (`upgrade --watch`); loop restarts onto served tip.
- `tests/main-batch-gate.test.ts`, `tests/publish-verified.test.ts`, `tests/diagnostic-filing-carries-output.test.ts`, `tests/browser-trial-failure-diagnosis.test.ts`: batch gate, diagnostic filings; browser failures keep failing test and error through noisy teardown in verdict, revert and gate records.
- `tests/worker-credit-handoff.test.ts`: provider-limit stops preserve work, naming commit for next account; `e2e:worker-credit-handoff`.

## Drive

`master status` reads loop state; tests inject preparers, probes, `tests/helpers/headless-runs.ts`. `master restart` runs `systemctl --user restart` (ExecStart: `master run`) when up, stopping or restart-queued; never two loops.

## Invariants

- Session requests are the first command-line message, never pasted.
- A failed launch releases its claim; run logs outlive runs.
- Prompts are pure functions: inputs adding nothing leave requests byte-identical.
- Workers never receive trusted evidence-producer credentials.
- Control-plane rework appends BLOCKING findings (else body), bounded by `reworkBriefMax`.

## Gotchas

- `tests/barrel-imports.test.ts`: import owners directly; only CLI imports `src/master.ts`. Daemon exports live in `src/daemon/*`; no `src/master-daemon.ts`.
- Prompt changes break exact-text assertions; grep first.
- A generated prompt never names `/tmp`.
