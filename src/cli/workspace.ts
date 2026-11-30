// Concern: workspace commands — sync with the base branch tip, and the supervised worker watch under lease.
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Work } from '../model.js';
import type { CliContext } from './context.js';
import { defineCommands, workMutation } from './registry.js';
import { setting } from '../setting.js';

const quietBranch = () => spawnSync('git', ['symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).stdout.trim();

export async function syncWork({ api, print }: CliContext, work: any) {
  const [{ attributeConflicts, hasConflictMarkers, parseLocalScopeDiff, regenerateManagedBlocks }, { resolveTimingBaseline, timedTestFile, timingBaselinePath }, { agentsRenderers, agentsTemplateSources, localGeneratedManifest, regenerateGenerated }] = await Promise.all([
    import('../sync.js'), import('../model/timing-companion.js'), import('./workspace-generated.js'),
  ]);
  // The canonical way to take the base branch: a merge keeps the worker's history and makes every
  // resolution visible. Files the repository declares generated are rendered afresh from the
  // merged sources rather than merged by hand; every other conflict is the worker's, reported with
  // the shipped items that landed it. The merge alone is judged (GY-1991): a file that differs from
  // the base is this branch's change to submit — the merge writer's trial and the independent review
  // decide it, nothing is classified, refused or restored here.
  const status = await api('status');
  const baseBranch = String(status.baseBranch ?? 'main');
  // GY-1523: the shared refs/remotes/origin/BASE the confinement re-exposes is the merge writer's own
  // tip, advanced by the writer: nothing is fetched and nothing is pushed.
  const cwd = process.cwd();
  // Git's own diagnostics still reach the worker, and a failure carries them, so a refused write names its path.
  const git = (...gitArgs: string[]) => {
    const result = spawnSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error || result.status !== 0) throw Object.assign(new Error(`git ${gitArgs.join(' ')} failed: ${result.stderr?.trim() || result.error?.message || `exit ${result.status}`}`), { stderr: result.stderr });
    return result.stdout.trim();
  };
  const quietly = (...gitArgs: string[]) => spawnSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const branch = git('symbolic-ref', '--short', 'HEAD');
  // Rework keeps the branch across attempts, so the checkout identifies its epoch: any directory
  // inside the registered workspace is that checkout — a worker may sync from a subdirectory —
  // while a sibling attempt's worktree lies outside it and never answers for this one.
  // GY-3632: a rework reuses its Builder's path, so the latest attempt registered there answers for it.
  const workspace = [...work.workspaces].sort((a: any, b: any) => b.epoch - a.epoch).find((w: any) => w.branch === branch && (resolve(w.path) === cwd || cwd.startsWith(`${resolve(w.path)}${sep}`)));
  if (!workspace) throw new Error(`Run sync from a workspace registered for ${work.key}; ${cwd} on ${branch} is not one`);
  // GY-3266: the requirements revision an operator recorded under this lease reaches the worker
  // here — every sync prints the revised criteria with what changed, and a completed merge also
  // acknowledges them (a heartbeat naming the policy revision), which complete waits for.
  const unsynced = work.unsyncedRevision ?? null;
  // GY-3298: the master's unread messages, with author and time; the completed sync acknowledges them.
  const unread = (work.messages ?? []).filter((message: any) => !message.acknowledged);
  const messages = unread.length ? { messages: unread.map(({ id, at, by, text }: any) => ({ id, at, by, text })) } : {};
  const epoch = workspace.epoch;
  const unmerged = () => quietly('diff', '--name-only', '--diff-filter=U').stdout.split('\n').filter(Boolean);
  const generated = await localGeneratedManifest(cwd);
  // A merge the previous sync left for the worker to resolve is continued, not restarted.
  const continuing = quietly('rev-parse', '-q', '--verify', 'MERGE_HEAD').status === 0;
  let baseTip: string, mergeBase: string, detail = '';
  if (continuing) { baseTip = git('rev-parse', 'MERGE_HEAD'); mergeBase = git('merge-base', 'HEAD', baseTip); }
  else {
    baseTip = git('rev-parse', `refs/remotes/origin/${baseBranch}`); mergeBase = git('merge-base', 'HEAD', baseTip);
    let merge = quietly('merge', '--no-commit', '--no-edit', `refs/remotes/origin/${baseBranch}`);
    detail = `${merge.stdout}${merge.stderr}`.trim();
    if (merge.status !== 0 && !unmerged().length) throw new Error(`git merge failed without a conflict to resolve: ${detail}`);
  }
  const regenerated: string[] = [];
  let conflicts = unmerged();
  if (conflicts.length && generated && conflicts.some(path => generated.files.includes(path))) {
    regenerateGenerated(cwd, generated);
    for (const path of conflicts.filter(path => generated.files.includes(path))) {
      if (hasConflictMarkers(await readFile(resolve(cwd, path), 'utf8'))) continue;
      git('add', '--', path); regenerated.push(path);
    }
  }
  if (conflicts.includes('AGENTS.md') && !conflicts.some(path => agentsTemplateSources.includes(path))) {
    const conflicted = await readFile(resolve(cwd, 'AGENTS.md'), 'utf8');
    const renderers = await agentsRenderers(cwd);
    const rendered = regenerateManagedBlocks(conflicted, text => renderers.managedInstructions(renderers.withoutMasterInstructions(text)));
    if (rendered !== null) { await writeFile(resolve(cwd, 'AGENTS.md'), rendered); git('add', '--', 'AGENTS.md'); regenerated.push(`AGENTS.md (managed blocks rendered from the ${renderers.source} templates)`); }
  }
  // The timing baseline conflicts by construction (GY-1875): every new test file adds one line to
  // a single map, so two items adding neighbouring test files conflict over lines that only balance
  // CI shards. Its merge is resolved the way the companion rule already lets the branch write it:
  // the base tip's file with this branch's own test-file lines, staged and listed as regenerated;
  // anything that cannot be so resolved, and every other conflict, is still the worker's. While a
  // timed test file is itself conflicted the baseline waits with it, so the rerun that continues the
  // merge resolves it against the tests the worker kept, never a line for one the base deleted.
  if (conflicts.includes(timingBaselinePath) && !conflicts.some(path => path !== timingBaselinePath && timedTestFile(path))) {
    const sides = await Promise.all([baseTip, 'HEAD', mergeBase].map(rev => quietly('show', `${rev}:${timingBaselinePath}`)));
    const resolved = resolveTimingBaseline(sides[0].stdout, sides[1].stdout, parseLocalScopeDiff(git('diff', '--raw', '-M', '-z', '--no-abbrev', mergeBase, 'HEAD'), ''),
      { mergeBase: sides[2].status === 0 ? sides[2].stdout : null, exists: path => existsSync(resolve(cwd, path)) });
    if (resolved !== null) { await writeFile(resolve(cwd, timingBaselinePath), resolved); git('add', '--', timingBaselinePath); regenerated.push(`${timingBaselinePath} (the base tip's file with this branch's own test-file lines)`); }
  }
  conflicts = unmerged();
  if (conflicts.length) {
    const landed = new Set(git('rev-list', `${mergeBase}..${baseTip}`).split('\n').filter(Boolean));
    // Attribution is a courtesy: an unreadable snapshot never hides the conflict list. A busy
    // runner can retire the keep-alive socket while the merge runs, so a failed read retries
    // twice on a fresh connection before the conflicts are reported unattributed (GY-864); an
    // answer, even an empty one, is taken as it is.
    let all: Work[] | null = null;
    for (let attempt = 0; attempt < 3 && all === null; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 250));
      all = await api('work-snapshot?view=coordination').then((snapshot: any) => Array.isArray(snapshot) ? snapshot : Array.isArray(snapshot?.work) ? snapshot.work : []).catch(() => null);
    }
    const remaining = attributeConflicts(conflicts, all ?? [], sha => landed.has(sha), generated?.files ?? []);
    print({ key: work.key, base: `origin/${baseBranch}`, baseTip, merged: false, conflicts: remaining, regenerated, detail,
      ...(unsynced ? { requirements: { policyRevision: unsynced.policyRevision, changed: unsynced.changed, criteria: work.criteria } } : {}), ...messages,
      next: `Resolve each remaining conflict (each names the shipped items that landed it), stage it, and rerun sync ${work.key}: it regenerates the generated files from the resolved sources and commits the merge.` });
    process.exitCode = 1; return;
  }
  // The merged sources decide what the generated files say, whether or not they conflicted.
  if (generated) {
    regenerateGenerated(cwd, generated);
    for (const path of generated.files) if (quietly('diff', '--quiet', '--', path).status !== 0 || quietly('ls-files', '--error-unmatch', '--', path).status !== 0) { git('add', '--', path); if (!regenerated.includes(path)) regenerated.push(path); }
  }
  if (quietly('rev-parse', '-q', '--verify', 'MERGE_HEAD').status === 0) git('commit', '--no-edit', '--quiet');
  else if (quietly('diff', '--cached', '--quiet').status !== 0) git('commit', '--quiet', '-m', `Regenerate generated files after sync ${work.key}`);
  if (unsynced || unread.length) await api(`work/${work.id}/heartbeat`, { epoch, ...(unsynced ? { syncedPolicyRevision: work.policyRevision } : {}), ...(unread.length ? { acknowledgedMessages: unread.map((message: any) => message.id) } : {}) });
  print({ key: work.key, base: `origin/${baseBranch}`, baseTip, head: git('rev-parse', 'HEAD'), merged: true, fetched: false, regenerated, generated: generated?.files ?? [], ok: true,
    ...(unsynced ? { requirements: { policyRevision: unsynced.policyRevision, changed: unsynced.changed, criteria: work.criteria } } : {}), ...messages,
    next: `Nothing is pushed: complete ${work.key} EPOCH --head submits the commit the shared object store already holds.` });
}

/** Local worktrees and the supervised worker launch. */
export const workspaceCommands = defineCommands([
  {
    name: 'sync',
    scope: 'work',
    help: [
      '  sync GY-N                     Merge origin/BASE (never rebase), regenerate generated files',
      '                                (docs indexes, AGENTS.md blocks, the timing baseline) instead of',
      '                                hand-merging them, and name the shipped items behind each',
      '                                remaining conflict; run before complete --head. Only merge',
      "                                conflicts are judged. It fetches nothing: the shared origin/BASE",
      "                                is the merge writer's tip",
    ],
    async run(context, work) {
      // A write the worker's sandbox refused is recorded as that, naming the sandbox and the path,
      // so the item never presents as a ready-gate refusal or an unexplained lapse (GY-134).
      try { await syncWork(context, work); } catch (error) {
        const [{ environmentBlocker, environmentFailure }, { keepBlockedWork }] = await Promise.all([import('../worker-sandbox.js'), import('./lease.js')]);
        const failure = environmentFailure(error); const epoch = [...work.workspaces].reverse().find((w: any) => w.branch === quietBranch())?.epoch ?? work.lease?.epoch;
        if (!failure || epoch === undefined) throw error;
        const reason = environmentBlocker(`sync ${work.key}`, setting('HERDR_AGENT_KIND'), failure);
        const partialWork = keepBlockedWork(work, epoch); await workMutation(context, work)('blocked', { epoch, reason, ...(partialWork ? { partialWork } : {}) });
        throw new Error(`${reason} Recorded as the blocker on ${work.key}.`);
      }
    },
  },
  {
    name: 'restore-branch',
    scope: 'work',
    help: [
      '  restore-branch GY-N EPOCH     Replace the leased attempt\'s own branch with HEAD after an',
      '                                contaminated branch: a lease push to that one branch,',
      '                                conditional on the tip just fetched; run after reset and sync',
    ],
    run: async (context, work) => (await import('./workspace-worktree.js')).restoreBranchWork(context, work),
  },
  {
    name: 'worktree',
    scope: 'work',
    help: ['  worktree GY-N EPOCH [BASE]    Reserve and create a local isolated worktree; an earlier attempt\'s hold on the branch is preserved and released'],
    run: async (context, work) => (await import('./workspace-worktree.js')).createWorktree(context, work),
  },
  {
    name: 'watch',
    help: ['  watch GY-N EPOCH -- COMMAND   Run a worker, heartbeat, stop on lease loss'],
    // Not work-scoped (GY-1033): the setup line comes from argv before any control-plane call, even the item lookup, once the epoch is checked (GY-1184).
    run: async context => (await import('../watch.js')).runWatch(context),
  },
]);
