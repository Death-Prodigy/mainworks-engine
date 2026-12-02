import { gateRecordPath, readGateRecord } from '../batch-gate.js';
import { defaultChildRun } from '../child-runner.js';
// Concern: GY-3835, GY-4297 — one headless planner run on an empty board: gathers the brief, 6-hour and
// 24-hour flow numbers, rework causes, 7-day growing source files (from origin/main), daily diagnostics
// and trial critical-path test files, runs a headless session, and files at most three unreleased draft
// items with why and simplest only (no criteria).
import {
  parseGrowingSourceFiles,
  parsePlannerDrafts,
  plannerPrompt,
  plannerResult,
  plannerTestSelection,
  plannerTrialCriticalPath,
  recentlyClosedDrafts,
  recentlyDeliveredTitles,
  type GrowingSourceFile,
  type PlannerInput,
  type PlannerOutcome,
} from '../daemon/planner.js';
import { readDaemonState } from '../daemon/state.js';
import { starvedShare } from '../daemon/supply-history.js';
import type { FlowNumbers } from '../flow-numbers.js';
import { fleetRequest } from '../fleet.js';
import { defaultHeadlessExec, headlessRunMs, startHeadlessWorker, type HeadlessExec } from '../headless-session.js';
import { liveRun } from '../runner/registry.js';
import type { ContainedStepInput } from '../model/contained-step.js';
import { duplicateTitleCode, RefusedResponse } from '../model/refusal.js';
import { runtimeReport } from '../model/token-costs.js';
import type { Work } from '../model/work.js';
import type { FlowReport } from '../server/flow.js';
import { credentialMaskFor } from './confinement.js';
import { accountLaunch, onSelectedSession, selectAccount } from './environments.js';
import { runtimeLoginHomes, type MasterConfig } from './profiles.js';

const failureText = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 400);
type PlannerRunEnd = { output: string; ok: boolean; containedStep?: ContainedStepInput | null };
const isDuplicateTitle = (error: unknown) => error instanceof RefusedResponse && (error.body as { code?: unknown } | null)?.code === duplicateTitleCode;

async function growingSourceFilesInRepo(root: string, baseBranch = 'main'): Promise<GrowingSourceFile[]> {
  for (const ref of [`origin/${baseBranch}`, 'HEAD']) {
    try {
      const out = await defaultChildRun('git', ['-C', root, 'log', ref, '--since=7.days', '--no-renames', '--numstat', '--format=', '--', 'src'], { timeoutMs: 10_000 });
      return out ? parseGrowingSourceFiles(out) : [];
    } catch { /* try fallback ref */ }
  }
  return [];
}

export async function runPlanner(
  root: string,
  config: MasterConfig,
  input: PlannerInput,
  deps: {
    headless?: HeadlessExec;
    coordinatorRoot?: string;
    flow?: () => Promise<FlowReport | null>;
    workSnapshot?: () => Promise<{ work?: Work[]; now?: string } | null>;
    growingSourceFiles?: () => Promise<readonly GrowingSourceFile[]> | readonly GrowingSourceFile[];
    createWork?: (body: Record<string, unknown>, idempotencyKey: string) => Promise<{ key?: string } | null>;
    select?: typeof selectAccount;
    timeoutMs?: number;
    startupMs?: number;
  } = {},
): Promise<PlannerOutcome> {
  if (!deps.createWork) return { skipped: 'no operator-agent configured to file drafts' };
  const select = deps.select ?? selectAccount;
  let selected: Awaited<ReturnType<typeof selectAccount>>;
  try { selected = await select(config, 'worker', { name: 'planner', principal: 'planner' }); }
  catch (error) { return { skipped: failureText(error) }; }

  const startedAt = new Date().toISOString();
  try {
    const brief = input.brief ?? await fleetRequest(config, 'product-brief').then(body => typeof body?.brief?.markdown === 'string' ? body.brief.markdown : null, () => null);
    const flowReport = deps.flow ? await deps.flow().catch(() => null) : await fleetRequest(config, 'flow').then(body => body as FlowReport, () => null);
    const needSnap = !input.deliveredTitles?.length || !input.closedDrafts?.length;
    const snap = needSnap
      ? await (deps.workSnapshot
          ? deps.workSnapshot().catch(() => null)
          : fleetRequest(config, 'work-snapshot').then(body => body as { work?: Work[]; now?: string }, () => null))
      : null;
    const snapNow = Date.parse(snap?.now ?? '') || Date.now();
    const deliveredTitles = input.deliveredTitles?.length
      ? input.deliveredTitles
      : Array.isArray(snap?.work) ? recentlyDeliveredTitles(snap.work, snapNow) : [];
    const closedDrafts = input.closedDrafts?.length
      ? input.closedDrafts
      : Array.isArray(snap?.work) ? recentlyClosedDrafts(snap.work, snapNow) : [];
    const trialCriticalPath = plannerTrialCriticalPath(root);
    const growingSourceFiles = deps.growingSourceFiles ? await deps.growingSourceFiles() : await growingSourceFilesInRepo(root, config.baseBranch ?? 'main');
    const testSelection = plannerTestSelection(root);
    const needStarved = (flowReport?.['6h'] && flowReport['6h'].starvedShare === undefined && input.starvedShare6h === undefined)
      || (flowReport?.['24h'] && flowReport['24h'].starvedShare === undefined && input.starvedShare24h === undefined);
    const daemonState = needStarved ? await readDaemonState(root, config).catch(() => null) : null;
    const starvedNow = Date.now();
    const withStarved = (window: FlowNumbers | undefined, hours: number, fromInput: number | null | undefined): FlowNumbers | null =>
      window ? { ...window, starvedShare: window.starvedShare !== undefined ? window.starvedShare : fromInput !== undefined ? fromInput : starvedShare(daemonState?.supplyHistory ?? [], hours, starvedNow) } : null;
    const prompt = plannerPrompt({ main: readGateRecord(gateRecordPath(root)), brief, flow6h: withStarved(flowReport?.['6h'], 6, input.starvedShare6h), flow24h: withStarved(flowReport?.['24h'], 24, input.starvedShare24h), trialCriticalPath, growingSourceFiles, testSelection, openTitles: input.openTitles, deliveredTitles, closedDrafts, freeSlots: input.freeSlots });

    let captured = '';
    const baseExec = deps.headless ?? defaultHeadlessExec();
    const exec: HeadlessExec = async (command, args, options) => {
      const output = await baseExec(command, args, options);
      captured = output;
      return output;
    };

    const ended = await onSelectedSession(selected, 'planner launch failed', async () => {
      const launch = accountLaunch({ kind: selected.account?.kind, approvals: 'auto', agentArgs: [], environment: {} }, selected.account, { headless: true, repositoryRoot: root });
      const credentialMask = credentialMaskFor(config, { runtimeHomes: runtimeLoginHomes(launch.environment, launch.contract?.homeVariable, launch.kind) });
      const timeoutMs = deps.timeoutMs ?? headlessRunMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      let settle!: (ended: PlannerRunEnd) => void;
      const done = new Promise<PlannerRunEnd>(resolve => {
        settle = result => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
      });
      const started = await startHeadlessWorker({
        name: 'planner',
        work: 'planner',
        subject: 'Empty-board planner draft',
        epoch: 1,
        principal: 'planner',
        account: launch.account,
        ...(launch.loginHome ? { loginHome: { ...launch.loginHome, cliPath: config.cliPath } } : {}),
        kind: launch.kind!,
        args: launch.args,
        contract: launch.contract,
        credentialMask,
        directory: root,
        supervisor: [],
        coordinatorRoot: deps.coordinatorRoot,
        environment: launch.environment,
        prompt,
        root,
        exec,
        timeoutMs,
        ...(deps.startupMs !== undefined ? { startupMs: deps.startupMs } : {}),
        settle: async result => settle(result),
      });
      if (started.ended) return started.ended;
      timer = setTimeout(() => {
        const bound = timeoutMs >= 60_000 ? `${Math.round(timeoutMs / 60_000)}-minute` : `${Math.max(1, Math.round(timeoutMs / 1000))}s`;
        const reason = `planner ran past its ${bound} bound and was stopped`;
        liveRun('planner')?.run.cancel(reason);
        settle({ ok: false, output: captured, containedStep: { step: 'worker', label: launch.kind!, argv: launch.args, cwd: root, env: launch.environment, error: reason } });
      }, timeoutMs);
      timer.unref?.();
      return await done;
    });

    const rawOutput = captured || ended.output;
    const reply = runtimeReport(rawOutput).reply ?? rawOutput;
    const drafts = parsePlannerDrafts(reply, { freeSlots: input.freeSlots });
    const filed: string[] = [];
    let dropped = 0;
    for (const [index, draft] of drafts.entries()) {
      const created = await deps.createWork(
        {
          title: draft.title,
          why: draft.why,
          simplest: draft.simplest,
          ...(draft.goal ? { goal: draft.goal } : {}),
          type: draft.type ?? 'feature',
          priority: draft.priority ?? 2,
          criteria: [],
          origin: 'planner',
          reason: 'Empty-board planner draft after 30 minutes without ready work.',
        },
        `planner-draft:${startedAt}:${index}`,
      ).catch((error: unknown) => {
        if (!isDuplicateTitle(error)) throw error;
        dropped += 1;
        return null;
      });
      if (created?.key) filed.push(created.key);
    }
    return {
      filed,
      result: plannerResult(filed, dropped, { ok: ended.ok, output: ended.output, failure: ended.containedStep?.error }, reply),
      ...(!ended.ok && !filed.length ? { failed: true } : {}),
    };
  } finally {
    await selected.release?.('the planner run ended').catch(() => false);
  }
}
