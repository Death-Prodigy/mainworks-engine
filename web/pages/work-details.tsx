import { PRODUCT_NAME } from '../../src/model/product';
import { useEffect, useState } from 'react';
import { ItemCostsView } from './costs';
import type { CostSummary } from '../../src/model/token-costs';
import LiveRun from '../components/live-run';
import { ChangedFiles, Checks, LeadDecisions, PipelineRow, useEvidence, type ChangedFile, type TaskTimings } from '../components/task-evidence';
import { friendlyName } from '../fun';
import { activeContainedFailures, containedStepLabel, deploySmokeRequired, formatShellArgv, isClosed, needsProductReview, type Work } from '../../src/model';
import { sessionSummary, transcriptRun, type SessionHandle } from '../../src/model/sessions';
import { handleEpoch } from '../../src/model/session-launch-window';
import { openAgentRequests } from '../../src/model/agent-requests';
import { humanDecisionLabel, humanOnlyRefusal, openHumanOnly, type HumanRequestRow } from '../../src/model/human-request';
import { diagnose, obligationLedger, proofPreview } from '../../src/coordination';
import Priority, { mayChangePriority } from '../components/priority';
import History from '../history';
import RequirementsEditor from '../requirements';
import { assignment } from '../../src/model/assignment';
import { trialFailedGround } from '../../src/model/rework-ground';
import { CandidatePr, CandidateSha, shortShas } from '../candidate';
import EvidenceArtifacts from '../components/evidence-artifacts';
import PostDeployment from '../components/post-deployment';
import TestCases from '../components/test-cases';
import Term, { Explained } from '../components/term';
import { age } from '../../src/model/format';
import { formatAge, statusDuration } from '../../src/model/duration';
import { historyLabel, overlapLine, whatIsLeft, type LeftGroup } from '../item-page';
import { plainStatus, statusSince } from '../../src/model/plain-status';
import { stageLabel, serveView } from '../../src/model/plain-stage';
import { groupWithin, nextActor, timedGroups } from '../groups';
import { checkStates, prSteps, stepHeld } from '../../src/model/pr-steps';
import { releaseView } from '../../src/model/release';
import { shownRisk } from '../../src/model-boundary/risk-class.js';
import StatusBadge from '../components/status-badge';
import StatusAge from '../components/status-age';
import { RequestCard } from './human-requests';
import type { Dashboard } from './dashboard';
import type { ItemPreview, ItemPreviewState } from '../../src/project-previews';

const marker: Record<string, { symbol: string; word: string; tone: string }> = {
  passed: { symbol: '✓', word: 'passed', tone: 'pass' }, failed: { symbol: '×', word: 'failed', tone: 'fail' }, revoked: { symbol: '×', word: 'withdrawn', tone: 'fail' },
  deferred: { symbol: '○', word: 'put off', tone: 'pending' }, unmeasured: { symbol: '○', word: 'pending', tone: 'pending' }, incomplete: { symbol: '○', word: 'pending', tone: 'pending' },
};
/** A sentence without its pull request mention: the plate names no pull request (GY-3392). */
const withoutPr = (sentence: string) => sentence.replace(/\s*(?:of|on|in)?\s*PR #\d+/g, '').replace(/\s+—/, ' —');
/** The first sentence, capped: the plain meaning on one line; the whole text stays in the tooltip and in the details. */
const oneLine = (text: string) => { const first = text.split(/(?<=[.;:])\s/)[0]; return first.length > 90 ? `${first.slice(0, 88).replace(/\s+\S*$/, '')}…` : first; };

const previewWords: Record<ItemPreviewState, string> = { starting: 'Starting', running: 'Running', failed: 'Failed', cleaned: 'Cleaned up' };
const productWords: Record<string, string> = { approved: 'Approved', 'changes-requested': 'Changes requested', rejected: 'Rejected', 'could-not-run': 'Could not run' };
/**
 * The product review (GY-2989): a user-facing feature is judged in the whole app's context before
 * it merges. The panel shows the standing verdict, the reviewer's findings and every screenshot the
 * verdict named, bound to the exact head it judged.
 */
export function ProductReviewPanel({ item, token }: { item: Work; token: string }) {
  const review = item.productReview;
  if (!review && !needsProductReview(item)) return null;
  const bindsHead = !!item.candidate && review?.sha === item.candidate.sha;
  return <section className="panel" aria-label="Product review"><h2>Product review <small>{review ? productWords[review.verdict] : 'not reviewed yet'}</small></h2>
    {review ? <>
      <p data-review-line>{friendlyName(review.reviewer) ?? 'The reviewer'} reviewed {bindsHead ? 'this version' : item.candidate ? 'an earlier version; the current one is reviewed again unless only non-UI files changed' : 'it'}, {formatAge(review.at, Date.now())} ago.</p>
      <details className="product-findings-fold"><summary>Reviewer's notes</summary>{review.findings && <p className="product-findings" style={{ whiteSpace: 'pre-wrap' }}>{review.findings}</p>}<p className="muted">Reviewed version <span className="mono">{review.sha.slice(0, 8)}</span></p></details>
      {review.screenshots.length > 0 && <div className="product-screenshots">{review.screenshots.map(shot => <ProductScreenshot key={`${review.sha}:${review.at}:${shot}`} item={item} name={shot} token={token}/>)}</div>}
    </> : <p className="muted">A user-facing feature is product-reviewed before it merges: a reviewer walks the head's preview — or the served app against the head's diff where no preview runs — and approves it, asks for changes, or rejects it.</p>}
  </section>;
}
/** The item's real-world checks (GY-2986): each proof, the commit it binds and the person's answer. */
function HumanChecksPanel({ item, token }: { item: Work; token: string }) {
  const checks = item.humanProofs ?? [];
  if (!checks.length) return null;
  return <section className="panel" aria-label="Real-world checks"><h2>Real-world checks</h2>
    {checks.map(check => <div className="criterion" key={check.id}><strong>{check.proof} {check.answer ? (check.answer.outcome === 'pass' ? 'passed' : 'failed') : 'waiting for a person'} for {check.sha.slice(0, 8)}</strong>
      <p>{check.ask}</p>
      {check.answer && <p>{check.answer.note} <small className="muted">{check.answer.ownerSaid ? `relayed by ${check.answer.by} from the owner: "${check.answer.ownerSaid}"` : check.answer.by}</small></p>}
      {check.answer?.photo && <ProductScreenshot item={item} name={check.answer.photo} token={token}/>}</div>)}
  </section>;
}
/**
 * The item's worker runs by attempt (GY-3259) — earlier accounts, failed runs and the one running
 * now, the same run the live session above streams — each opening its log: what the worker printed,
 * stdout and stderr, read from the host that ran it through the item's run-log endpoint.
 */
function WorkerRunsPanel({ item, token }: { item: Work; token: string }) {
  const runs = (item.sessions ?? []).filter(handle => handle.kind === 'implementation' && transcriptRun(handle.transcript))
    .sort((a, b) => (handleEpoch(a) || 0) - (handleEpoch(b) || 0) || a.startedAt.localeCompare(b.startedAt));
  if (!runs.length) return null;
  return <section className="panel" aria-label="Worker runs"><h2>Runs by attempt</h2>{runs.map(handle => <WorkerRunLog key={handle.id} item={item} handle={handle} token={token}/>)}</section>;
}
type RunLogChunk = { run: { account: string | null; kind: string }; lines: { at: string; stream: string; text: string }[]; cursor: number; ended: boolean };
function WorkerRunLog({ item, handle, token }: { item: Work; handle: SessionHandle; token: string }) {
  const [log, setLog] = useState<{ account: string | null; lines: RunLogChunk['lines'] } | null>(null), [error, setError] = useState('');
  const read = async () => {
    const lines: RunLogChunk['lines'] = [];
    let cursor = 0, account: string | null = null;
    // Chunk by chunk to the end, bounded: a page never pulls an unbounded log.
    for (let chunks = 0; chunks < 32; chunks++) {
      const response = await fetch(`/api/work/${encodeURIComponent(item.id)}/runs/${transcriptRun(handle.transcript)}/log?cursor=${cursor}`, { headers: { Authorization: `Bearer ${token}` } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) return setError(body.error ?? `The log could not be read (${response.status})`);
      const chunk = body as RunLogChunk;
      account = chunk.run.account; lines.push(...chunk.lines);
      if (chunk.cursor === cursor || !chunk.lines.length) break;
      cursor = chunk.cursor;
    }
    setError(''); setLog({ account, lines });
  };
  const epoch = handleEpoch(handle) || '?', state = handle.state === 'running' ? 'running' : handle.outcome ? `ended: ${shortShas(handle.outcome)}` : 'ended';
  return <details className="worker-run" data-run={transcriptRun(handle.transcript)} onToggle={event => { if (event.currentTarget.open) void read(); }}>
    <summary>Attempt {epoch} · {handle.principal} · {handle.runtime}{log?.account ? ` on ${log.account}` : ''} · {state}</summary>
    {error ? <p className="amber">{error}</p> : !log ? <p className="muted">Reading the log…</p> : log.lines.length
      ? <pre className="run-log" aria-label={`Log of attempt ${epoch}`}>{log.lines.map(line => `${line.at.slice(11, 19)} ${line.stream} ${line.text}`).join('\n')}</pre>
      : <p className="muted">The run has printed nothing yet.</p>}
  </details>;
}
/** One screenshot of the product review: a link to an image hosted elsewhere, or the uploaded image the control plane keeps, read with the session's token. Keyed by the review's head and time, so a fresh verdict reusing a name mounts afresh and reads its own image. */
function ProductScreenshot({ item, name, token }: { item: Work; name: string; token: string }) {
  const linked = /^https?:\/\//i.test(name);
  const [src, setSrc] = useState<string | null>(null), [failed, setFailed] = useState(false);
  useEffect(() => {
    if (linked) return;
    let url: string | null = null, active = true;
    void fetch(`/api/work/${encodeURIComponent(item.id)}/product-review/screenshots/${encodeURIComponent(name)}`, { headers: { Authorization: `Bearer ${token}` } })
      .then(response => { if (!response.ok) throw new Error(String(response.status)); return response.blob(); })
      .then(blob => { if (active) setSrc(url = URL.createObjectURL(blob)); }, () => { if (active) setFailed(true); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [item.id, name, token, linked]);
  return <figure className="product-screenshot">
    {linked ? <><a href={name} target="_blank" rel="noopener noreferrer">Open screenshot ↗</a><figcaption className="mono">{name}</figcaption></>
      : src ? <><img className="artifact-preview" src={src} alt={`Product review screenshot ${name}`}/><figcaption className="mono">{name}</figcaption></>
      : <small className="muted">{failed ? `Screenshot ${name} is unavailable` : `Loading screenshot ${name}…`}</small>}
  </figure>;
}
/** One kept screenshot of the item's merge trial (GY-3267), read with the session's token. */
function TrialShot({ item, name, side, sha, token }: { item: Work; name: string; side: 'before' | 'after'; sha: string; token: string }) {
  const [src, setSrc] = useState<string | null>(null), [failed, setFailed] = useState(false);
  useEffect(() => {
    let url: string | null = null, active = true;
    void fetch(`/api/work/${encodeURIComponent(item.id)}/trial-screenshots/${encodeURIComponent(name)}/${side}`, { headers: { Authorization: `Bearer ${token}` } })
      .then(response => { if (!response.ok) throw new Error(String(response.status)); return response.blob(); })
      .then(blob => { if (active) setSrc(url = URL.createObjectURL(blob)); }, () => { if (active) setFailed(true); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [item.id, name, side, token]);
  return <figure className="trial-shot">
    <figcaption>{side === 'before' ? 'Before' : 'After'} · <span className="mono">{sha.slice(0, 8)}</span></figcaption>
    {src ? <img className="artifact-preview" src={src} alt={`${side} screenshot of case ${name}`}/>
      : <small className="muted">{failed ? `The ${side} screenshot is no longer kept` : `Loading the ${side} screenshot…`}</small>}
  </figure>;
}
/**
 * GY-3267: what the merge trial's browser run of each case saw — the base tip before the change
 * and the candidate with it, side by side, so a change to the app is seen without opening the
 * install. An item whose trial ran no browser case keeps none, and shows none.
 */
export function TrialScreenshotsPanel({ item, token }: { item: Work; token: string }) {
  const shots = item.trialScreenshots;
  if (!shots?.cases.length) return null;
  return <section className="panel" aria-label="Screenshots"><h2>Screenshots <small>the merge trial's browser run, before and after</small></h2>
    {shots.cases.map(entry => <div className="trial-shots" key={entry.case}>
      <h3 className="trial-case">{entry.case}</h3>
      <div className="trial-pair">
        {entry.before ? <TrialShot item={item} name={entry.case} side="before" sha={shots.baseTip} token={token}/> : null}
        {entry.after ? <TrialShot item={item} name={entry.case} side="after" sha={shots.mergeSha} token={token}/> : null}
      </div>
    </div>)}
  </section>;
}
const caseMarks = { pass: marker.passed, fail: marker.failed, unrun: marker.unmeasured } as const;
/**
 * The item's local preview (GY-1902): its link while it runs, its state and why it ended, the
 * commit it serves and each declared case's actual result on it. The control plane records it; it
 * is no evidence, so it moves no requirement.
 */
export function PreviewPanel({ preview }: { preview: ItemPreview }) {
  return <section className="panel item-preview" aria-label="Preview"><h2>Preview <small>{previewWords[preview.state]}</small></h2>
    <dl className="facts">
      <div><dt>Link</dt><dd>{preview.state === 'running' || preview.endReason === 'idle' ? <a href={`${preview.path}/`} target="_blank" rel="noopener noreferrer">{preview.path}/ ↗</a> : <span className="mono">{preview.path}</span>}{preview.endReason === 'idle' ? ' · stopped while unused; open it to restart' : ''}</dd></div>
      {preview.lastUsedAt && <div><dt>Last used</dt><dd>{new Date(preview.lastUsedAt).toLocaleString()}</dd></div>}
      <div><dt>State</dt><dd>{previewWords[preview.state]}{preview.endReason ? ` · ${preview.endReason}` : ''}{preview.cleanedAt ? ` · cleaned ${new Date(preview.cleanedAt).toLocaleString()}` : ''}</dd></div>
      <div><dt>Commit</dt><dd><span className="mono">{preview.sha.slice(0, 8)}</span>{preview.source === 'base' ? ' · the base branch, until a change is submitted' : ''}</dd></div>
      <div><dt>Application</dt><dd>{preview.application} · {preview.runner} runner</dd></div>
      {preview.instance && <div><dt>Isolation</dt><dd>state <span className="mono">{preview.instance}</span>{preview.database ? <> · database <span className="mono">{preview.database}</span></> : null} · {preview.secrets?.length ? preview.secrets.join(', ') : 'no production credentials'}</dd></div>}
    </dl>
    <ul className="proof-markers">{preview.cases.map(entry => <li key={entry.case} className={`marker-${caseMarks[entry.result].tone}`}>{caseMarks[entry.result].symbol} {entry.case} {caseMarks[entry.result].word}{entry.reason ? ` · ${entry.reason}` : ''}</li>)}</ul>
    {preview.detail && <p className="muted">{preview.detail}</p>}
  </section>;
}

/**
 * One work item's page (GY-161), the Task page (GY-3599). Its first screen is the header: the
 * title; the state with its time (GY-108: its Work row's number); a link to the pull request, or
 * to the commit of a change the control plane observed itself (GY-3173); the Builder and the model
 * the session reported; the diff stats; one state-changing action; the key and commit, small; and,
 * when it differs from the title, the item's own why (GY-3382) or plain summary (GY-2011). Under
 * it, for a task that is stuck or waiting, one sentence on why and one on what happens next. Then
 * the pipeline row — where the time went — and four tabs: Checks and diff (the merge trial's checks
 * with the failing output, the changed files and each file's diff, then the evidence the proofs
 * kept: the trial's browser screenshots, the product review, the real-world checks), Live session
 * (the Builder's terminal, read-only, or its saved output), Lead (the Lead's decisions) and Details
 * (what changed for the user, the description and criteria, the preview, Costs and Activity). A
 * decision only the human may make is answered right here. Everything technical — what is left per
 * gate and who clears it (GY-171), gate internals, sessions and their attach commands, review
 * provider, next action, agent requests, evidence — is in one collapsed "Technical details" section
 * under Details, and policy changes are in the admin Edit menu.
 */
export default function WorkDetails({ item, work, status, token, observedAt, jobs, events, busy, editingRequirements, setEditingRequirements, action, api, refresh, setSelected, setView, sessionEpoch, signOut }: Dashboard & { item: Work }) {
  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  const plain = plainStatus(item, now);
  // The recorded blocker is written once, under Blocker as recorded (GY-1739): any other line that
  // quotes it, whole or from its opening words onward, points there instead.
  const unechoed = (text: string) => { const b = item.blocker; if (!b) return text; if (text.includes(b)) return text.split(b).join('the recorded blocker, above');
    const head = b.slice(0, 60), at = b.length > 60 ? text.indexOf(head) : -1; return at < 0 ? text : `${text.slice(0, at)}the recorded blocker, above`; };
  // The same duration and the same threshold the card carries; this view is another view of it.
  const release = releaseView(status);
  const serve = serveView(status);
  const held = stepHeld(item, now, null, release);
  const worker = assignment(item, now);
  const admin = status?.actor?.role === 'admin';
  const proofs = proofPreview(item, work, new Date(now));
  const postDeployment = <PostDeployment item={item} repository={status?.repository}/>;
  // The inverted loop, as this item sees it: what the control plane says to do next, which
  // executor has it, who is waiting on a decision, and every session that can be watched or read.
  const sessions = sessionSummary(item, new Date(now));
  // Shown running only while its latest observation is working or idle, and fresh (GY-172).
  const running = sessions.filter(handle => handle.live);
  const requests = openAgentRequests(item, new Date(now));
  // What this item needs from the operator themselves, from the same human-only rule table the
  // Needs you page renders: it is answered there, in this session, never on a command line.
  const waitingOnYou: HumanRequestRow[] = (status?.humanOnly ?? openHumanOnly([{ work: item }], now)).filter((row: HumanRequestRow) => row.id === item.id);
  const actions = item.actionQueue?.actions ?? [];
  // Escape returns to the page the item was opened from, unless the reader is typing.
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => { if (event.key === 'Escape' && !(event.target as HTMLElement | null)?.closest?.('input, textarea, select, [role="dialog"]')) setSelected(null); };
    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [setSelected]);
  // The Work page's own classification of this item, so its badge is the tile that led here. A
  // merged item is off the board (Done, GY-1979) and its page still renders, badge Shipped.
  const group = groupWithin(item, work, now, status?.humanOnly, release);
  const steps = prSteps(item, now, release, serve);
  const actor = nextActor(item, group, now, release, work);
  // Work closed without merging has no state: no bar, nothing left, nobody acting (`prSteps`).
  const closed = isClosed(item);
  // The state sentence, in plain words and without the pull request: the plate names none (GY-3392).
  // A parked request says what it is about once; its card below carries the ask (GY-1408), so neither line restates it.
  const stateSentence = group === 'needs-you' && item.humanRequest ? `Waiting on your decision about ${humanDecisionLabel[item.humanRequest.kind]}.`
    // GY-3987: moving work says what is happening; the state word sits beside the title already.
    : group === 'moving' ? `${steps.detail.replace(/^./, c => c.toUpperCase())}.`
      // Waiting work is described by what it waits for, never by who last held it.
      : group === 'up-next' || group === 'backlog' ? (actor.who === 'Nobody yet' ? actor.does : group === 'backlog' ? 'Not released for work yet.' : item.reworkRequested ? 'Sent back for changes; waiting for a builder.' : 'Released for work; waiting for a builder.')
        : withoutPr(plain.sentence).replace(/^Stuck: /, '').replace(/^./, c => c.toUpperCase());
  // What is left, one plain line per unmet requirement, grouped by the step that owns it (web/item-page.ts).
  const left = whatIsLeft(item, now, release);
  const overlap = overlapLine(item, work);
  const leftGroup = (group: LeftGroup) => <section key={group.state} className="left-step" aria-label={`${group.label} state`}>
    <h3>{group.label} <small>· cleared by {group.who}</small></h3>
    <ul className="left-list">{group.lines.map(text => <li key={text}><Explained sentence={text}/></li>)}</ul></section>;
  // Each required check as the test gate reads it, the same states the Test step counts.
  const checks = checkStates(item);
  // The review gate's own verdict.
  const reviewGate = item.gates.find(g => g.name === 'review');
  // The risk class of the delta the merge would apply (GY-1521), judged by the repository
  // policy the control plane serves on /api/status, the one its gates use (GY-1843).
  const risk = shownRisk(item, status?.repositoryPolicy);
  const review = !reviewGate || reviewGate.passed ? 'Approved' : reviewGate.reasons.some(r => r.startsWith('Outstanding change requests')) ? 'Changes requested' : 'Waiting for approval';
  // GY-3392: the page leads with why — the item's own why sentence (GY-3382), else its plain summary
  // (GY-2011), else the title. What changed for the user is the plain summary, once it is not itself the lead.
  const plainSentence = typeof item.summary === 'string' ? item.summary.trim() : '';
  const whySentence = typeof item.why === 'string' ? item.why.trim() : '';
  const lead = whySentence || plainSentence || item.title;
  const whatChanged = plainSentence && plainSentence !== lead ? plainSentence : '';
  // GY-3599: the evidence beside the item — where the time went, the change's files, and the model the Builder's session reported.
  const timings = useEvidence<TaskTimings>(api, `work/${encodeURIComponent(item.id)}/timings`, item.revision);
  const files = useEvidence<{ files: ChangedFile[] }>(api, item.candidate ? `work/${encodeURIComponent(item.id)}/diff` : null, item.candidate?.sha)?.files ?? (item.candidate ? null : []);
  const costs = useEvidence<CostSummary & { builder?: { model: string; accountModel: string | null; differs: boolean } | null }>(api, `costs?work=${encodeURIComponent(item.key)}`, item.revision);
  const [tab, setTab] = useState<typeof tabs[number]>(tabs[0]);
  const trial = timings?.trial && timings.trial.head === item.candidate?.sha ? timings.trial : null;
  // The trial of this head failed when a refusal says so (a hold such as 'trial passed ahead of review' is not a failure, GY-1524) or a step of its verdict failed.
  const refusal = trialFailedGround(item) ? item.mergeLedger!.refusal!.reason : null;
  const trialHasFailed = !!refusal || !!trial?.steps.some(step => step.result === 'failed');
  // Its failure holds the task as stuck only until the Lead has sent it back. From then the state, its time and the next step are the task's own, as its Work row reads them; the failing counts stay as the why.
  const trialFailed = trialHasFailed && !item.reworkRequested;
  // The Builder: who holds or last held the task, and the newest run of theirs the host keeps.
  const builderRun = (item.sessions ?? []).filter(handle => handle.kind === 'implementation' && transcriptRun(handle.transcript)).sort((a, b) => a.startedAt.localeCompare(b.startedAt)).at(-1);
  const builder = worker.owner ?? builderRun?.principal ?? null, builderName = builder ? friendlyName(builder) ?? builder : null;
  const model = costs?.builder ?? null;
  // One state-changing action, named with verb and object.
  const act = !admin || item.stage === 'done' ? null
    : !item.ready || item.hold ? { label: 'Release task', run: () => action(item.id, 'ready', { expectedRevision: item.revision }) }
      : item.blocker ? { label: 'Unblock task', run: () => action(item.id, 'unblock', { reason: 'Unblocked from the Task page', expectedRevision: item.revision }) }
        : { label: 'Hold task', run: () => action(item.id, 'hold', { reason: 'Held from the Task page', expectedRevision: item.revision }) };
  // Stuck or waiting: one sentence why, one on what happens next. Moving work reads the same two lines as where it is now.
  const stuck = !closed && group !== 'shipped' && (group !== 'moving' || held.overdue || trialFailed || plain.tone === 'stuck');
  // A waiting or stuck task's why names a failed trial by its counts, also once the Lead has sent the task back on it — unless something else holds the task now; the output itself is under Checks, shown once.
  const failures = trial?.groups.filter(entry => entry.failed > 0).map(entry => `${entry.failed} of ${entry.total} ${entry.name === 'tests' ? 'test files' : 'e2e cases'} failed`).join(', ');
  const why = stuck && trialHasFailed && (trialFailed || plain.tone !== 'stuck') ? `Its merge trial failed${failures ? `: ${failures}` : ''}.` : stateSentence;
  // Time in state, one number everywhere (GY-108): what the task's Work row counts while the task moves or is blocked, overdue mark and all; since it entered its group's state in the groups that carry no clock; from the trial's end while a failed trial holds it.
  const entered = group === 'needs-you' ? item.humanRequest?.at ?? statusSince(item, now) : statusSince(item, now);
  const inState = closed ? null : trialFailed ? statusDuration(trial?.finishedAt ?? item.stageEnteredAt, now)
    : group && timedGroups.has(group) ? held : statusDuration(entered, now, true);
  const add = files?.reduce((sum, file) => sum + file.additions, 0), del = files?.reduce((sum, file) => sum + file.deletions, 0);
  const panel = (name: typeof tabs[number], content: React.ReactNode) => <div role="tabpanel" aria-label={name} className="task-panel" hidden={tab !== name}>{content}</div>;
  return <article className="item-page" aria-label={item.title}>
    <button type="button" className="text-button back" autoFocus onClick={() => setSelected(null)}>← Back</button>
    <div className="task-header">
      <div className="page-heading">
        <h1 data-title>{item.title}</h1>
        <div className="page-actions">
          {item.candidate && <CandidatePr repository={status?.repository} candidate={item.candidate} workKey={item.key} observation={item.observation}/>}
          {act && <button type="button" disabled={busy} onClick={act.run}>{act.label}</button>}
        </div>
      </div>
      <div className="item-meta">
        <span data-task-state>{trialFailed ? <StatusBadge group="blocked">Stuck</StatusBadge> : group && <StatusBadge group={group}/>} <strong>{trialFailed ? 'Test merge failed' : stageLabel(item, now, release, serve)}</strong>{inState && <> · <StatusAge held={inState}/></>}</span>
        {builderName && <span data-builder title={builder!}>Builder {builderName}</span>}
        {files && files.length > 0 && <span className="mono" data-diff-stats>+{add} −{del} · {files.length} {files.length === 1 ? 'file' : 'files'}</span>}
      </div>
      {lead !== item.title && <p className="item-title-full" data-lead-sentence data-why={whySentence ? 'true' : 'false'} data-plain-summary={!whySentence && plainSentence ? 'true' : 'false'}>{lead}</p>}
    </div>
    <section className={`panel where-now group-${group ?? 'shipped'}`} aria-label="Where it is now">
      {item.reworkRequested && item.lastRework?.reason && <p className="notice" data-rework-reason>Sent back because: {item.lastRework.reason}</p>}
      <p className="page-fact" {...(stuck ? { 'data-stuck-why': true } : {})}><span className="next-label">{stuck ? 'Why:' : 'Now:'}</span> <span className={`status-sentence tone-${plain.tone}`}><Explained sentence={why}/></span></p>
      <p className="next-line" {...(stuck ? { 'data-stuck-next': true } : {})}><span className="next-label">Next:</span> {trialFailed ? 'It goes back to a Builder with this output, or is tried again if the main branch was at fault.'
        : actor.does && actor.does !== steps.label && actor.does !== why && !waitingOnYou.length ? <><strong>{actor.who}</strong> — {actor.does}</>
          : <><strong>{actor.who.replace(' (automatic)', '')}</strong>{nextAction[actor.who] ? ` ${nextAction[actor.who]}` : null}</>}</p>
      {waitingOnYou.map(row => <RequestCard key={row.request.id} row={row} refusal={humanOnlyRefusal(row.rule, status?.actor ?? {})} busy={busy} open={() => {}} signIn={signOut}
        answer={(text, post) => action(row.id, row.answer.post.command, { ...post, [row.answer.post.field]: text })} send={body => action(row.id, row.answer.post.command, body)}/>)}
      {item.violations.map(v => <div className="notice danger" key={v}>{shortShas(v)}</div>)}
    </section>
    {!closed && <PipelineRow item={item} timings={timings} median={status?.pipelineTime?.median ?? null} now={now}/>}
    <div role="tablist" aria-label="Task evidence" className="task-tabs">{tabs.map(name => <button key={name} type="button" role="tab" aria-selected={tab === name} onClick={() => setTab(name)}>{name}</button>)}</div>
    {panel('Checks and diff', <>
      <div className="task-evidence"><Checks trial={trial} output={refusal ?? trial?.output ?? null}/><ChangedFiles item={item} files={files} api={api}/></div>
      <TrialScreenshotsPanel item={item} token={token}/>
      <ProductReviewPanel item={item} token={token}/>
      <HumanChecksPanel item={item} token={token}/>
    </>)}
    {panel('Live session', tab !== 'Live session' ? null : builderRun ? <>
      <p className="muted">{builderRun.principal === builder ? builderName : friendlyName(builderRun.principal) ?? builderRun.principal}'s session on {builderRun.host}, read-only.</p>
      <LiveRun workId={item.id} run={transcriptRun(builderRun.transcript)!} token={token}/>
      <WorkerRunsPanel item={item} token={token}/>
    </> : <p className="muted" data-no-session>{!builderName ? 'No Builder has started yet; one starts when this task is released for work.'
      : item.stage === 'ready' || item.stage === 'build' ? `${builderName}'s output shows here once its session starts writing.`
      : `${builderName} finished building; no session runs on this task now.`}</p>)}
    {panel('Lead', <LeadDecisions events={events} now={now}/>)}
    {panel('Details', <>
      {whatChanged && <p className="what-changed" data-what-changed><strong>What changed:</strong> {whatChanged}</p>}
      {item.simplest && <p className="item-title-full muted" data-simplest><strong>Simplest:</strong> {item.simplest}</p>}
      <div className="item-meta"><small className="mono muted" data-task-ids>{item.key}{item.candidate ? ` · ${item.candidate.sha.slice(0, 8)}` : ''}</small>{model && <span data-model={model.differs ? 'differs' : 'same'} className={model.differs ? 'amber' : undefined}>Model <span className="mono">{model.model}</span>{model.differs ? ` ▲ not the account's ${model.accountModel}` : ''}</span>}{item.owner && <span>Owner · {item.owner}</span>}<span>{item.type.replace(/^./, c => c.toUpperCase())}</span><Priority item={item} disabled={busy} onChange={mayChangePriority(status?.actor) ? priority => { void action(item.id, 'priority', { priority, source: 'dashboard' }); } : undefined}/><span className="mono">{item.id}</span></div>
    <details className="panel item-details-fold" aria-label="Description and criteria"><summary>Description and criteria</summary>
      {item.description ? <p className="item-description">{item.description}</p> : <p className="muted">No description.</p>}
      <section className="requirements" aria-label="Requirements"><h2>Requirements <small>{item.criteria.length} · {proofs.filter(p => p.status === 'passed').length} of {proofs.length} proofs passed</small></h2>
        {(item.warnings ?? []).map(warning => <p className="amber" key={warning}>{warning}</p>)}
        {item.criteria.map(ac => { const own = proofs.filter(p => p.criterion === ac.id); const met = own.length > 0 && own.every(p => p.status === 'passed');
          return <div className={`criterion ${met ? 'criterion-met' : 'criterion-pending'}`} key={ac.id}>
            <details className="criterion-full"><summary><span className="criterion-mark" title={met ? 'Met' : 'Pending'}>{met ? '✓' : '○'}</span> <span className="criterion-line"><span className="mono">{ac.id}</span> · <span className="criterion-text" title={ac.text}>{oneLine(ac.text)}</span></span></summary><p>{ac.text}</p></details>
            <ul className="proof-markers">{own.map(p => <li key={p.proof} className={`marker-${marker[p.status]?.tone ?? 'pending'}`}>{marker[p.status]?.symbol ?? '○'} <Term term="proof">{p.proof}</Term> {marker[p.status]?.word ?? p.status}{p.stands ? ` · ${p.stands}` : ''}</li>)}</ul></div>; })}</section>
    </details>
    {item.preview && <PreviewPanel preview={item.preview}/>}
    {(() => {
      const failures = activeContainedFailures(item);
      if (!failures.length) return null;
      const heading = failures.length === 1 ? `${containedStepLabel[failures[0]!.step]} failure` : 'Contained step failures';
      return <section className="panel" aria-label={heading} data-contained-failures>
        <h2>{heading}</h2>
        {failures.map(failure => {
          const head = failure.sha ?? item.candidate?.sha ?? null;
          return <div className="criterion" key={`${failure.step}:${failure.at}`}>
            <p><strong>{containedStepLabel[failure.step]} failed</strong>{head ? <> on <span className="mono">{head.slice(0, 8)}</span></> : null} · <code>{failure.repro}</code></p>
            <details><summary>Details</summary>
              <p className="muted">{failure.error}</p>
              <pre className="run-log mono">{formatShellArgv(failure.argv)}</pre>
              <pre className="run-log mono">{Object.entries(failure.env).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n')}</pre>
            </details>
          </div>;
        })}
      </section>;
    })()}
      <ItemCostsView costs={costs?.windows ? costs : null}/>
    {/* The Lead tab lists its decisions; here only the full record, folded. */}
    <section className="panel activity" aria-label="Activity"><h2>Activity</h2>
      {!events.length && <p className="muted">Nothing recorded yet.</p>}
      <details className="full-history"><summary>{historyLabel(events.length)}</summary><History key={item.id} events={events}/></details>
    </section>
    {admin && item.stage !== 'done' && <details className="edit-menu"><summary>Edit</summary>
      <p className="muted">These change the rules for this item and need fresh proof afterwards.</p>
      <button disabled={busy} onClick={() => setEditingRequirements(v => !v)}>Revise requirements</button>
    </details>}
    {editingRequirements && <RequirementsEditor key={`${item.id}:${item.policyRevision}`} item={item} all={work} api={api} onSaved={async () => { const epoch = sessionEpoch.current; setEditingRequirements(false); await refresh(epoch); }}/>}
    {/* Everything technical, one click down, in the control plane's own vocabulary. */}
    <details className="more-details" aria-label="Technical details"><summary>Technical details</summary>
      {/* GY-3392: the plate says who acts next; the gate detail it replaced lives here, still one plain
          line per unmet requirement with who clears it, but without the count. */}
      {left.length > 0 && <section aria-label="What is left"><h3>What is left</h3>{left.map(leftGroup)}</section>}
      <section aria-label="Change"><h3>Change</h3>
        {item.candidate ? <dl className="facts">
          <div><dt><Term term="commit" focusable={false}>Commit</Term></dt><dd className="candidate-details"><CandidateSha repository={status?.repository} sha={item.candidate.sha} workKey={item.key}/></dd></div>
          {item.observation?.files && <div><dt>Changes</dt><dd>{item.observation.files.length} {item.observation.files.length === 1 ? 'file' : 'files'}</dd></div>}
          <div><dt>Risk</dt><dd className="risk-details">{risk.risk}{risk.reasons.length ? <small> · {risk.reasons.join(' · ')}</small> : <small> · no sensitive path in the merge delta</small>}</dd>{risk.estimated && <dd className="risk-estimate"><small>Read here by the generic default rules; the gates use this repository's <code>graphyard.json</code> policy (<code>mainworks work {item.key}</code>).</small></dd>}</div>
          <div><dt>Checks</dt><dd>{checks.length ? checks.map(check => `${check.name} ${check.state}`).join(' · ') : 'none required'}</dd></div>
          <div><dt>Review</dt><dd>{!item.policy.review ? 'not required' : review}</dd></div>
        </dl> : <p className="muted">No change submitted yet.</p>}
      </section>
      <TestCases item={item} api={api}/>
      <h3>About this item</h3>
      <dl className="facts">
        <div><dt>Owner</dt><dd>{item.owner ?? 'Nobody yet'}</dd></div>
        <div><dt>Worker</dt><dd className="assignment-details">{worker.active ? worker.label : worker.owner ? worker.text : 'Nobody yet'}</dd></div>
      </dl>
      {plain.blocking && <p className="blocking-now"><strong>Blocking now:</strong> <Explained sentence={plain.blocking}/></p>}
      {/* The recorded blocker as its agent wrote it, here and nowhere else (GY-1739): every other line reads its summary. */}
      {item.blocker && <p className="blocker-recorded"><strong>Blocker as recorded:</strong> <span className="mono">{item.blocker}</span></p>}
      <div className="tags"><span>{item.type}</span><span>P{item.priority}</span><span data-plain-stage>{stageLabel(item, now, release, serve)}</span><span>In this step for {age(item.stageEnteredAt, now)}</span><span>Policy v{item.policyRevision}</span><span>Revision {item.revision}</span>{deploySmokeRequired(item.policy) && <span><Term term="post-deploy check">e2e:deploy-smoke</Term> after deploy</span>}</div>
      <h3>Worker assignment</h3><p>{worker.text}</p>{worker.owner && <p className="muted">Worker ID: {worker.owner} · assignment {worker.epoch}</p>}<p>{worker.active && item.lease ? `Active lease · expires ${new Date(item.lease.expiresAt).toLocaleTimeString()}` : 'No active assignment'}</p>{item.workspaces.map(w => <code key={w.epoch}>{w.host}:{w.path}<br/>{w.branch} · assignment {w.epoch}</code>)}
      {postDeployment}
      {status?.deploys?.items?.includes(item.key) && (status.deploys.runs.length > 0 || status.deploys.problem) && <><h3>Deploys</h3>{status.deploys.runs.map((run: { stage: string; commit: string; startedAt: string; endedAt: string; exitCode: number | null; tail: string[] }) => <details className="criterion" key={run.stage}><summary>{run.stage === 'uat' ? 'UAT' : 'Production'}: {run.exitCode === 0 ? 'done' : `failed (exit ${run.exitCode ?? 'none'})`} · {new Date(run.startedAt).toLocaleString()} to {new Date(run.endedAt).toLocaleTimeString()}</summary><pre className="run-log">{run.tail.join('\n')}</pre><p className="muted">Commit {run.commit.slice(0, 12)}</p></details>)}{status.deploys.problem && <p className="amber">{status.deploys.problem}</p>}</>}
      <h3>Gate decisions</h3>{item.gates.map(g => <div className="gate" key={g.name}><strong className={g.passed ? 'green-text' : 'amber'}>{g.passed ? '✓' : '○'} {g.name}</strong>{g.reasons.map(r => <p key={r}>{r === item.blocker ? 'The recorded blocker, above' : shortShas(r)}</p>)}</div>)}
      <h3>Coordination</h3>{diagnose(item, work, observedAt, jobs).filter(d => d.message !== item.blocker).map((d, i) => <div className="criterion" key={i}><strong>{shortShas(d.message)}</strong><p>{shortShas(d.next)}</p></div>)}
      {!!item.exclusiveResources?.length && <p>Exclusive resources: {item.exclusiveResources.join(', ')}. Reserved only while an assignment lease is active.</p>}
      {overlap && <p className="overlap-line">{overlap}. Coordinate the changes; this warning does not establish a semantic conflict.</p>}
      <h3>Code review</h3><p>Independent reviewer session</p>
      <h3>Next action</h3>
      {item.nextAction && <p className="next-action"><strong>Next:</strong> <code>{item.nextAction.kind}</code></p>}
      {item.nextAction
        ? <p>The control plane computes <code>{item.nextAction.kind}</code> for this item{item.nextAction.gate ? <> from the <strong>{item.nextAction.gate}</strong> gate’s refusal “{shortShas(unechoed(item.nextAction.refusal ?? ''))}”</> : ''}: {shortShas(unechoed(item.nextAction.reason))}. {item.nextAction.llmRole ? `The action starts a session whose judgment is ${item.nextAction.llmRole}; running the action itself needs no model.` : 'Running it needs no language model at all.'}</p>
        : <p className="muted">The control plane has no outstanding action for this item.</p>}
      {actions.map(row => <div className="criterion" key={row.id}><strong>{row.kind} · {row.state}{row.claim ? ` · ${row.claim.executor} on ${row.claim.host}` : ''}</strong>
        <p>Requested by {row.requestedBy} {age(row.requestedAt, now)} ago · attempt {row.attempts}{row.resolution ? ` · last result: ${shortShas(unechoed(row.resolution))}` : ''}</p>
        <ul>{row.history.slice(-5).map((entry, index) => <li key={index}>{entry.event}{entry.executor ? ` by ${entry.executor}` : ''}: {shortShas(unechoed(entry.reason))}</li>)}</ul></div>)}
      {running.length > 0 && <><h3>Sessions running now</h3><ul className="sessions">{running.map(handle => <li key={handle.id}>
        <strong>{handle.kind}</strong> · {handle.principal} · {handle.runtime} on {handle.host} · working on {shortShas(handle.subject)} · {age(handle.startedAt, now)} · seen {formatAge(handle.seenAt ?? handle.updatedAt, now)} ago<br/><code>{handle.attach}</code></li>)}</ul></>}
      <h3>Sessions ({sessions.length})</h3>
      {sessions.length === 0 && <p className="muted">No session has recorded a handle on this item.</p>}
      {sessions.map(handle => <div className="criterion" key={handle.id}><strong>{handle.live ? '▶' : handle.state === 'running' ? '?' : '■'} {handle.kind} · {handle.principal}</strong>
        <p>{handle.runtime} on {handle.host}{handle.workspace ? ` · workspace ${handle.workspace}` : ''}{handle.tab ? ` · tab ${handle.tab}` : ''}{handle.pane ? ` · pane ${handle.pane}` : ''} · {shortShas(handle.subject)}</p>
        <p>{handle.live ? `Running for ${age(handle.startedAt, now)}` : handle.state === 'running' ? `Not seen for ${formatAge(handle.seenAt ?? handle.updatedAt, now)}` : `Finished ${age(handle.endedAt ?? handle.updatedAt, now)} ago${handle.outcome ? `: ${shortShas(handle.outcome)}` : ''}`}</p>
        <code>{handle.attach}</code></div>)}
      <h3>Agent requests ({(item.agentRequests ?? []).length})</h3>
      {requests.length > 0 && <div className="notice"><strong>{requests.length === 1 ? 'An agent is waiting' : `${requests.length} agents are waiting`} on a decision</strong>
        <ul>{requests.map(r => <li key={r.id}>{r.requestedBy} recorded a {r.type} {age(r.at, now)} ago and released its lease: {shortShas(r.reason)} — decided by {r.decider.who}{r.decider.command ? <> (<code>{r.decider.command}</code>)</> : ''}</li>)}</ul></div>}
      {(item.agentRequests ?? []).length === 0 && <p className="muted">No agent has recorded a typed request on this item.</p>}
      {(item.agentRequests ?? []).map(request => <div className="criterion" key={request.id}><strong>{request.state === 'open' ? '○' : '✓'} {request.type} · {request.requestedBy}</strong>
        <p>{shortShas(request.reason)}</p>
        <p>Decided by {request.decider.who}{request.decider.command ? ` · ${request.decider.command}` : ''} · recorded {age(request.at, now)} ago{request.releasedLease ? ' and the attempt released its lease' : ''}{request.state === 'resolved' ? ` · resolved: ${shortShas(request.resolution ?? 'no reason recorded')}` : ''}</p></div>)}
      <h3>Acceptance criteria and required proof</h3>{item.criteria.map(ac => <div className="criterion" key={ac.id}><strong>{ac.id} · {ac.text}{ac.bootstrap ? ' · bootstrap mode' : ''}</strong>{ac.bootstrap && <p className="amber">Proof deferred by {ac.bootstrap.declaredBy} on {new Date(ac.bootstrap.declaredAt).toLocaleString()} at policy v{ac.bootstrap.policyRevision}: {shortShas(ac.bootstrap.reason)}. Review, CI and every other criterion still gate this item. The proof is not dropped — it stays owed on {ac.bootstrap.contractPaths.join(', ')} and the next change touching that contract must produce it.</p>}</div>)}
      {proofs.map(p => <div className="criterion" key={`${p.criterion}:${p.proof}`}><strong>{p.criterion} · {p.proof} · {p.status}</strong><p>{p.status === 'deferred' ? `Deferred in bootstrap mode; recorded as an obligation on ${p.bootstrap?.contractPaths.join(', ')}` : p.scenario ? `Scenario v${p.scenario.revision} in ${p.scenario.environment}` : 'Requires an authorized producer or manual operator evidence'} · current candidate and policy v{item.policyRevision}</p>{p.status !== 'deferred' && p.bootstrap && <p className="amber">Inherited from {p.bootstrap.key} {p.bootstrap.criterionId} because this item plans to touch {p.bootstrap.contractPaths.join(', ')}. A bootstrap deferral cannot be renewed by the change that inherits it.</p>}{item.proofGaps?.includes(p.proof) && <p className="amber">No principal was authorized to produce {p.proof} when this intent was recorded. Open Proof authority and grant it before dispatch.</p>}</div>)}
      {(() => { const ledger = obligationLedger(work); return ledger.length > 0 && <><h3>Bootstrap obligations ({ledger.length})</h3><p className="muted">Deferred proofs still owed across this repository. An obligation clears only when a delivered change produces trusted passing evidence for it; no operator command retires one.</p>{ledger.map(o => <div className="criterion" key={`${o.workId}:${o.criterionId}:${o.proof}`}><strong>{o.proof} · owed by {o.key} {o.criterionId}</strong><p>{shortShas(o.reason)} · contract {o.contractPaths.join(', ')} · declared by {o.declaredBy} on {new Date(o.declaredAt).toLocaleString()} at policy v{o.policyRevision}</p><p>{o.inheritedBy.length ? `Inherited by ${o.inheritedBy.join(', ')}` : 'No planned work touches this contract yet'}</p></div>)}</>; })()}
      {!!item.releaseDeliveries?.length && <><h3>Observed delivery</h3>{item.releaseDeliveries.map(d => <p key={d.environment}>Verified in {d.environment} · release {d.releaseId} r{d.releaseRevision} · generation {d.generation} · {new Date(d.verifiedAt).toLocaleString()}</p>)}<p className="muted">Independently observed runtime identity over a common interval, recorded once per environment. The merge above is a separate fact.</p></>}
      <h3>Evidence ({item.evidence.length})</h3>{item.evidence.map(e => <div className="criterion evidence-row" key={e.id}><strong>{e.revocation ? '⦸' : e.result === 'pass' ? '✓' : '×'} {e.proof}</strong><p>{e.trusted ? 'Trusted producer' : 'Worker assertion'} · {e.producer} · {e.sha.slice(0, 8)} · {e.executed} executed / {e.skipped} skipped</p>{e.reason && <p>Attested: {e.reason}</p>}{e.revocation && <p className="amber">Revoked by {e.revocation.actor}: {shortShas(e.revocation.reason)}</p>}{e.reuse && <p className="muted">Reused from the pass observed {new Date(e.reuse.observedAt).toLocaleString()} on {e.reuse.sourceSha.slice(0, 8)} (attempt sequence {e.reuse.sequence}, policy {e.reuse.policy.id} r{e.reuse.policy.revision}); a newer live attempt supersedes it.</p>}<EvidenceArtifacts evidence={e} token={token} observedAt={observedAt}/></div>)}
      {/* A change the control plane observed itself is never pushed: its head lives only in the install's object store, so it is checked out by its commit into a worktree of the install's checkout under /tmp, which leaves that checkout — the control plane's own files — as it is. */}
      {(builderRun || item.candidate) && <div className="task-commands muted"><span>From your terminal:</span>
        {builderRun && <code>tail -f .graphyard/worker-runs/{transcriptRun(builderRun.transcript)}/log.jsonl</code>}
        {item.candidate && (item.observation?.source === 'control-plane'
          ? timings?.checkout && <code>git -C {timings.checkout} worktree add /tmp/{item.key} {item.candidate.sha}</code>
          : <code>git fetch origin {item.candidate.branch} && git checkout FETCH_HEAD</code>)}
      </div>}
    </details>
    </>)}
  </article>;
}
const tabs = ['Checks and diff', 'Live session', 'Lead', 'Details'] as const;
/** GY-3987: what whoever moves a moving task does next, so the Next line names an action, not only an actor. */
const nextAction: Record<string, string> = {
  'Builder agent': 'hands in the change',
  'Reviewer agent': 'approves it or sends it back',
  'Prover agent': 'runs the proofs',
  'Automated checks': 'finish, then it merges',
  'Master agent': 'clears what holds it',
  [`${PRODUCT_NAME} (automatic)`]: 'tests and merges it, then it goes live',
};
// The document this page renders: a settled delivery's is read when it is opened (GY-422).
export { useOpenedWork } from '../opened-work';
