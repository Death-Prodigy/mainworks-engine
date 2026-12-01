// Concern: the daily catalog's placement (GY-3874, GY-3974): its cases dealt into shards across the
// ready test machines and lanes on this machine, each shard's failures read back as gate checks.
import type { CatalogShard } from '../batch-gate.js';
import type { TrialE2eCase } from '../merge-writer/e2e-trial.js';
import { HostDroppedError, caseTestsRemoteable, localOnlyTestPattern, realFreeCores, type HostReading } from '../merge-writer/remote-shards.js';
import type { MergeWriterReads } from './cycle-merge-writer.js';
import { message } from './state.js';

export type CatalogRun = { failed: string[]; details: Record<string, string>; outputs: Record<string, string[]> };
/** How many lines of a failure's output its diagnostic filing carries (GY-3265). */
export const outputLines = 80;
export const lines = (out: string) => out.split('\n').map(line => line.trim()).filter(Boolean);
/** An e2e case that failed, went missing or executed nothing. */
export const caseFailed = (entry: TrialE2eCase) => entry.failed > 0 || !!entry.missing || entry.executed === 0;
/** Each of `entries`' failing steps and last output lines, by proof (GY-3264, GY-3265). */
export const caseDetails = (entries: readonly TrialE2eCase[]): Record<string, string> =>
  Object.fromEntries(entries.filter(entry => entry.failingStep).map(entry => [entry.proof, entry.failingStep!]));
export const caseOutputs = (entries: readonly TrialE2eCase[]): Record<string, string[]> =>
  Object.fromEntries(entries.filter(entry => entry.output?.length).map(entry => [entry.proof, entry.output!.slice(-outputLines)]));

/**
 * GY-3874: the daily catalog's cases split into shards across the ready test machines and this
 * machine, as a merge trial splits its test files; the cases a remote shard cannot run (Docker,
 * nested confinement, a named environment) stay on this machine. Each remote shard goes to the
 * host with the most free CPU first and, when that host drops it, to the next. Every shard ends by
 * `deadline`, the 45-minute limit.
 * GY-3974: a shard runs its cases one after another, so a test machine takes one shard per six of
 * its free cores, and every case it may run stays off this machine, the slowest and busiest one,
 * which runs its own cases in lanes of at most `laneCases` cases, at most `lanesHere` at once. Cases are
 * dealt by weight, from the commit's own timing baseline, so the lanes are cut the same way after a
 * loop restart and each lane's run is found again.
 */
const laneCases = 75, lanesHere = 4;
/** GY-3974: the shards a test machine runs at once, from one to four: a heavy job takes six cores (machineSlots). */
const hostLanes = (host: HostReading) => Math.min(4, Math.max(1, Math.round(realFreeCores(host) / 6)));

/**
 * GY-3974: `cases` over `lanes` shards, heaviest first onto the shard with the least time so far, so
 * the split is the same whenever the weights are; the cases in `first` all go to the first shard.
 */
function dealCases(cases: readonly string[], lanes: number, weighs: Record<string, number>, first: ReadonlySet<string> = new Set()): string[][] {
  const shards: string[][] = Array.from({ length: Math.max(1, lanes) }, () => []), load = shards.map(() => 0);
  for (const proof of [...cases].sort((a, b) => weighs[b]! - weighs[a]! || a.localeCompare(b))) {
    const shard = first.has(proof) ? 0 : load.indexOf(Math.min(...load));
    shards[shard]!.push(proof); load[shard]! += weighs[proof]!;
  }
  return shards;
}

/** The catalog's `cases` at `commit` over the test machines and this one; `runHere` runs a group of cases on this machine. */
export async function shardedCatalog(reads: MergeWriterReads & { git: NonNullable<MergeWriterReads['git']> }, commit: string, cases: readonly string[], deadline: number,
  runHere: (group: readonly string[]) => Promise<CatalogRun>): Promise<CatalogRun & { shards: CatalogShard[] }> {
  const remote = await reads.gate?.catalogHosts?.(commit, deadline).catch(() => undefined);
  try {
    const ready = [...remote?.hosts ?? []].sort((a, b) => realFreeCores(b) - realFreeCores(a));
    const lanes = ready.flatMap(host => Array<typeof host>(hostLanes(host)).fill(host));
    const here: string[] = [], roaming: string[] = [], sandboxed: string[] = [], provisioned = new Set<string>(), weighs: Record<string, number> = {};
    // A case bound to a Compose application needs Docker, which only this machine gives it.
    let compose = new Set<string>();
    // GY-3542's timing baseline: a case weighs its start and the recorded time of the tests it names, as a trial's shards weigh their files.
    let durations: Record<string, number> = {};
    const [configRaw, baselineRaw, treeRaw] = await Promise.all([
      reads.git(['show', `${commit}:graphyard.json`]).catch(() => ''),
      reads.git(['show', `${commit}:tests/helpers/timing-baseline.json`]).catch(() => ''),
      reads.git(['ls-tree', '-r', '--name-only', commit, '--', 'e2e/cases/']).catch(() => ''),
    ]);
    try {
      const delivery = JSON.parse(configRaw).delivery ?? {};
      const kinds = new Map<string, string>((delivery.applications ?? []).map((application: { id: string; kind: string }) => [application.id, application.kind]));
      compose = new Set(Object.entries<string>(delivery.cases ?? {}).filter(([, app]) => kinds.get(app) === 'compose').map(([id]) => `e2e:${id}`));
    } catch { /* no graphyard.json binds a case */ }
    try { durations = JSON.parse(baselineRaw).files ?? {}; } catch { /* no baseline: every case weighs its start */ }
    const extrasByCase = new Map<string, string[]>();
    for (const file of lines(treeRaw)) {
      const match = /^e2e\/cases\/([^/]+)\.d\/[^/]+\.json$/.exec(file);
      if (!match) continue;
      const list = extrasByCase.get(match[1]!) ?? [];
      list.push(file);
      extrasByCase.set(match[1]!, list);
    }
    for (const list of extrasByCase.values()) list.sort();
    const recorded = Object.values(durations).sort((a, b) => a - b), median = recorded[recorded.length >> 1] ?? 0;
    // GY-4458/GY-4480: inspect cases with bounded concurrency using the single recursive ls-tree above.
    const inspected: { proof: string; weight: number; bucket: 'here' | 'sandboxed' | 'roaming'; provisioned: boolean }[] = new Array(cases.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(16, cases.length) }, async () => {
      while (next < cases.length) {
        const index = next++, proof = cases[index]!, name = proof.slice(4);
        const extraFiles = extrasByCase.get(name) ?? [];
        const [base, ...extra] = await Promise.all([
          reads.git(['show', `${commit}:e2e/cases/${name}.json`]).catch(() => ''),
          ...extraFiles.map(file => reads.git(['show', `${commit}:${file}`]).catch(() => '')),
        ]);
        const text = [base, ...extra].join('\n');
        const named = [...new Set(text.match(/tests\/[\w./-]+\.[cm]?[jt]s/g) ?? [])];
        const weight = 5_000 + named.reduce((sum, file) => sum + (durations[file] ?? median), 0);
        const environment = /"environment"/.test(base);
        // GY-4111: a case tagged `sandbox` needs the confined runtime sandbox, so only a host whose probe says it works there takes it.
        const bucket = compose.has(proof) || environment || localOnlyTestPattern.test(text) || !await caseTestsRemoteable(named, file => reads.git(['show', `${commit}:${file}`]))
          ? 'here'
          : /"tags"\s*:\s*\[[^\]]*"sandbox"/.test(base) ? 'sandboxed' : 'roaming';
        inspected[index] = { proof, weight, bucket, provisioned: environment };
      }
    }));
    for (const entry of inspected) {
      weighs[entry.proof] = entry.weight;
      if (entry.bucket === 'here') here.push(entry.proof);
      else if (entry.bucket === 'sandboxed') sandboxed.push(entry.proof);
      else roaming.push(entry.proof);
      // GY-3296: a named environment is provisioned around one trial, so its cases share a lane.
      if (entry.provisioned) provisioned.add(entry.proof);
    }
    // With no test machine every case runs here.
    if (!lanes.length) { here.push(...roaming); roaming.length = 0; }
    const sandboxLanes = lanes.flatMap((host, index) => host.sandbox ? [index] : []);
    if (!sandboxLanes.length) here.push(...sandboxed);
    const local = dealCases(here, Math.min(lanesHere, Math.max(1, Math.ceil(here.length / laneCases))), weighs, provisioned).filter(group => group.length);
    const shards = dealCases(roaming, lanes.length, weighs);
    if (sandboxLanes.length) dealCases(sandboxed, sandboxLanes.length, weighs).forEach((group, index) => shards[sandboxLanes[index]!]!.push(...group));
    const dropped = new Map<string, string>(), started = reads.now();
    const shard = (host: string, group: readonly string[], run: CatalogRun) => ({ host, cases: group.length, ms: reads.now() - started, ...run });
    const failure = (detail: string): CatalogRun => ({ failed: ['e2e-catalog'], details: { 'e2e-catalog': detail }, outputs: {} });
    const onHost = async (index: number) => {
      const group = shards[index]!, reasons: string[] = [];
      const sandbox = group.some(proof => sandboxed.includes(proof));
      for (const host of [lanes[index]!, ...ready.filter(other => other !== lanes[index] && (other.sandbox || !sandbox))]) {
        // A host a sibling shard dropped keeps the reason it was dropped for.
        if (dropped.has(host.name)) { reasons.push(dropped.get(host.name)!); continue; }
        try {
          // A case the trial leaves out (a Compose preview or the fixture's own application) returns no
          // result, here as on this machine; the daily served run proves it.
          const failing = (await remote!.run(host.name, index + 1, group)).filter(caseFailed);
          return shard(host.name, group, { failed: failing.map(entry => entry.proof), details: caseDetails(failing), outputs: caseOutputs(failing) });
        } catch (error) {
          if (!(error instanceof HostDroppedError)) return shard(host.name, group, failure(`shard ${index + 1} on ${host.name}: ${message(error)}`));
          dropped.set(host.name, error.message);
          reasons.push(error.message);
        }
      }
      // GY-4160: when every remote host dropped the shard for a missing-image / pull-denied fault, run it locally in the same gate instead of failing the gate.
      if (reasons.length && reasons.every(reason => /\bmissing image \S/.test(reason))) return shard('local', group, await runHere(group));
      return shard('none', group, failure(`no test machine took shard ${index + 1} of ${group.length} cases: ${reasons.join('; ')}`));
    };
    const ran = await Promise.all([
      ...shards.map((group, index) => group.length ? onHost(index) : shard('none', group, { failed: [], details: {}, outputs: {} })),
      ...local.map(async group => shard('local', group, await runHere(group))),
    ]);
    return { failed: [...new Set(ran.flatMap(shard => shard.failed))], outputs: Object.assign({}, ...ran.map(shard => shard.outputs)),
      details: ran.reduce<Record<string, string>>((all, shard) => {
        for (const [check, detail] of Object.entries(shard.details)) all[check] = all[check] ? `${all[check]}; ${detail}` : detail;
        return all;
      }, {}),
      shards: ran.filter(shard => shard.cases).map(({ host, cases, ms }) => ({ host, cases, ms })) };
  } finally { await remote?.close().catch(() => undefined); }
}
