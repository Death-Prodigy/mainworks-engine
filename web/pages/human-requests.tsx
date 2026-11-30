import { useRef, useState } from 'react';
import { hostOwnerAddKind, humanDecisionLabel, humanOnlyRefusal, humanProofRule, itemHumanOnlyRows, openHumanOnly, recommendedFirst, type HumanOnlyChoice, type HumanOnlyPost, type HumanRequestRow } from '../../src/model/human-request';
import { formatDuration } from '../../src/model/duration';
import { shortShas } from '../../src/model/format';
import { answerableHumanProof } from '../../src/model/human-proof';
import { humanAsk } from '../../src/model/human-ask';
import type { Dashboard } from './dashboard';
import { EmptyState, PageHeader } from '../components/page-layout';
import { hostsNeedingUpdate, hostUpdateCommand } from '../components/top-bar';

/**
 * What waits on the human, and nothing else: every action the server will take from the
 * operator's own credential alone — a decision only a human may make (goals and priorities,
 * money or a third-party account, a credential for a person) and the real-world checks only a
 * person can make. Everything else — every blocker, escalation and approval an agent identity
 * may run — is the Master's, on the Master page (GY-3394), never here.
 *
 * The page renders the human-only rule table (src/model/human-request.ts) and holds no list of
 * kinds itself: each row says which rule raised it, how the operator answers it, and what an
 * agent identity is told instead, so a rule added to that table is listed here without a change
 * to this file (GY-102). Answering is the whole resumption, in this authenticated session: no
 * credential is ever handled on a command line. Recently answered requests stay listed so the
 * human can see what their answer set in motion.
 */
export default function HumanRequestsPage({ work, status, observedAt, action, busy, setSelected, signOut }: Dashboard) {
  const now = Number.isNaN(observedAt) ? Date.now() : observedAt;
  // The rows the server derived from the rule table. A client whose status read has not landed
  // yet still sees every rule whose instances live on the work documents it already holds,
  // derived here from that same table.
  const rows: HumanRequestRow[] = [...(status?.humanOnly ?? openHumanOnly(work.map(item => ({ work: item })), now))].sort((a, b) => b.waitedMs - a.waitedMs);
  // GY-4345: a machine whose helper cannot self-update is run in a terminal, never answered here; the server raises its row from the loop's hosts.
  const ownerAdds = rows.filter(row => row.rule === hostOwnerAddKind);
  const requests = itemHumanOnlyRows(rows);
  const answered = work.flatMap(item => (item.humanRequests ?? []).filter(request => request.answer).map(request => ({ item, request })))
    .sort((a, b) => b.request.answer!.at.localeCompare(a.request.answer!.at)).slice(0, 10);
  // Only the operator's own session may answer: the server refuses anything else with the very
  // words the rule carries, so a session it refuses is shown the refusal instead of the form.
  const refusalFor = (row: HumanRequestRow) => humanOnlyRefusal(row.rule, status?.actor ?? {});
  const actor = status?.actor;
  // GY-3299: worker-pool growth the loop could not do caps how many items run at once until its cause is fixed.
  const growth: string | null = typeof status?.setup?.workerGrowth === 'string' ? status.setup.workerGrowth : null;
  // GY-3517: compute machines whose host helper is too old for this release take no trial work until their owner updates them.
  const outdated = hostsNeedingUpdate(status);
  const open = requests.length + (growth ? 1 : 0) + (outdated.length ? 1 : 0) + ownerAdds.length;
  return <>
    <PageHeader title="Needs you" fact={open ? `${open} ${open === 1 ? 'action waits' : 'actions wait'} on you.` : 'Nothing is waiting on you.'}>
      Only you decide goals and priorities, money and accounts, and sign-ins for people; the Lead decides the rest.</PageHeader>
    {actor && <p className="muted signed-in-as">Signed in as <strong>{actor.displayName ?? actor.id}</strong> · {signedInAs(actor)}</p>}
    {growth && <div className="card human-request" data-worker-growth><div className="card-top"><strong>Worker pool cannot grow</strong></div><p>{growth}</p></div>}
    {outdated.length > 0 && <div className="card human-request" data-host-update-request><div className="card-top"><strong>Compute machines need an update</strong></div>
      <p>{outdated.join(', ')} {outdated.length === 1 ? 'takes' : 'take'} no trial work until updated. In a terminal here, run {outdated.map(host => hostUpdateCommand(host)).join(', ')}.</p></div>}
    {ownerAdds.map(row => <div key={row.work} className="card human-request" data-host-owner-add={row.work}><div className="card-top"><strong>Update {row.work}&rsquo;s host helper</strong><span title={`Asked ${row.request.at}`}>Waiting {formatDuration(row.waitedMs / 60000)}</span></div>
      <p>{row.work} runs an old helper that cannot self-update. Run <span className="mono">{row.request.needed}</span> once (sudo asked once).</p></div>)}
    {requests.length === 0 ? !growth && !outdated.length && !ownerAdds.length && <EmptyState title="All clear.">Goals, money, accounts and credentials for people come here when an item needs one of them.</EmptyState>
      : <div className="cards">{requests.map(row => <RequestCard key={row.request.id} row={row} refusal={refusalFor(row)} busy={busy} open={() => setSelected(row.id)} signIn={signOut}
        answer={(text, post) => action(row.id, row.answer.post.command, { ...post, [row.answer.post.field]: text })} send={body => action(row.id, row.answer.post.command, body)}/>)}</div>}
    {work.flatMap(item => (item.humanProofs ?? []).filter(check => check.answer?.ownerSaid).map(check => <section className="panel" key={check.id}>
      <strong>{item.key} · {check.proof}</strong><p>relayed by {check.answer!.by} from the owner: "{check.answer!.ownerSaid}"</p>
      {!humanOnlyRefusal('human-proof', actor ?? {}) && answerableHumanProof(item, { ...check, answer: null }) && <button disabled={busy} onClick={() => action(item.id, 'human-proof', { request: check.id, reverses: check.answer!.at, outcome: check.answer!.outcome === 'pass' ? 'fail' : 'pass', note: 'Owner reversed the relayed answer' })}>Reverse check answer</button>}
    </section>))}
    {answered.length > 0 && <section className="panel" aria-label="Recently answered"><h2>Recently answered</h2><ul className="shipped-list">{answered.map(({ item, request }) => <li key={`${request.id}:${request.answer!.at}`}>
      <button className="text-button" onClick={() => setSelected(item.id)}>{item.key} <span data-title>{item.title}</span></button>
      <span className="muted">{humanDecisionLabel[request.kind]} · {request.answer!.outcome} by {request.answer!.by} after {formatDuration(request.answer!.waitedMs / 60000)}</span>
      <span>{shortShas(request.answer!.text)}</span>
      {request.answer!.ownerSaid && <><span>relayed by {request.answer!.by} from the owner: "{request.answer!.ownerSaid}"</span>
        {!humanOnlyRefusal('human-request', actor ?? {}) && !item.humanRequest && item.humanRequests?.findLast(entry => entry.id === request.id) === request && <button disabled={busy} onClick={() => action(item.id, 'answer', { request: request.id, reverses: request.answer!.at, outcome: request.answer!.outcome === 'declined' ? 'provided' : 'declined', answer: 'Owner reversed the relayed answer' })}>Reverse answer</button>}</>}
    </li>)}</ul></section>}
  </>;
}

/** Who this session is, as the Needs you page says it: the operator's human session, or what else it is. */
function signedInAs(actor: { role?: string | null; sessionKind?: string | null }) {
  return actor.role === 'admin' && actor.sessionKind === 'human' ? 'human operator' : `${actor.role ?? 'unknown role'} (${actor.sessionKind ?? 'undeclared'} session)`;
}
/** The one action a session that may not answer is offered (GY-738): sign in as the operator, never a command to run. */
const signInAction = 'Sign in as the operator';

/**
 * One waiting action, read like a short note from a colleague (GY-1408): the ask as its heading,
 * then what the requester recommends, labelled Recommended, with why in one line (GY-1410), its
 * steps as a numbered list, then the choices, the recommended one first and preselected. Each is said once; what the
 * requester recorded for the next agent (the exact need, the reason, the terminal command) is
 * folded under "Details for agents", closed by default. Its choices are buttons, each one click
 * (GY-738): a note beside them is optional, except for a choice that asks for words (a different
 * cap) or a secret (sealed to the requesting host). A session the rule refuses is told why and
 * offered the operator's sign-in. Free words stay available, folded away, never the primary path.
 */
export function RequestCard({ row, refusal, busy, open, answer, send, signIn }: { row: HumanRequestRow; refusal: string | null; busy: boolean; open(): void; answer(text: string, body: Record<string, unknown>): Promise<void>; send?(body: Record<string, unknown>): Promise<void>; signIn?(): void }) {
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [secret, setSecret] = useState('');
  const [photo, setPhoto] = useState<{ name: string; mediaType: string; bytes: string } | null>(null);
  const check = row.rule === humanProofRule.kind;
  // No answer goes out while the chosen photo is being read or could not be read, so one never loses it silently.
  const [photoRead, setPhotoRead] = useState<'none' | 'reading' | 'read' | 'failed'>('none');
  const chosenPhoto = useRef<File | null>(null);
  const choosePhoto = (file: File | null) => {
    chosenPhoto.current = file;
    setPhoto(null);
    setPhotoRead(file ? 'reading' : 'none');
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => { if (chosenPhoto.current === file) { setPhoto({ name: file.name, mediaType: file.type, bytes: String(reader.result).split(',')[1] }); setPhotoRead('read'); } };
    reader.onerror = () => { if (chosenPhoto.current === file) setPhotoRead('failed'); };
    reader.readAsDataURL(file);
  };
  const post: HumanOnlyPost = row.answer.post;
  // The recommended choice comes first, labelled, and is the form's default: Enter takes it (GY-1410).
  const choices = recommendedFirst(row.choices ?? []);
  const recommended = choices.find(choice => choice.recommended);
  // A refused answer (the server declined it, the network dropped) is reported by the page's error
  // notice and resolves normally, so nothing here clears on resolution: what the operator typed
  // stays until this card leaves the page, which only the refresh after a successful answer does,
  // when the request is no longer open. A credential cleared while its request still stands may
  // be unrecoverable, so a failed submission keeps every field for the retry.
  const submit = (body: Record<string, unknown>) => { if (text.trim()) void answer(text.trim(), body); };
  const choose = (choice: HumanOnlyChoice) => {
    const body = { ...choice.body, ...(choice.note && note.trim() ? { [choice.note]: note.trim() } : {}), ...(choice.input === 'secret' ? { secret } : {}), ...(photo ? { photo } : {}) };
    void (send ? send(body) : answer('', body));
  };
  const ready = (choice: HumanOnlyChoice) => !busy && photoRead !== 'reading' && photoRead !== 'failed' && (choice.input !== 'text' || !!note.trim()) && (choice.input !== 'secret' || !!secret);
  return <div className="card human-request">
    <div className="card-top"><button className="text-button" onClick={open}>{row.work} <span data-title>{row.title}</span></button><span title={`Asked ${row.request.at}`}>Waiting {formatDuration(row.waitedMs / 60000)}</span></div>
    <h3>{shortShas(humanAsk(row.request))}</h3>
    {row.request.recommendation ? <p className="human-why human-recommendation"><strong>Recommended:</strong> {shortShas(row.request.recommendation)}{row.request.why && <span className="muted"> {row.request.why}</span>}</p>
      : row.request.why && <p className="human-why">{row.request.why}</p>}
    {!!row.request.steps?.length && <ol className="human-steps">{row.request.steps.map((step, index) => { const url = /^Open (\S+)$/.exec(step)?.[1]; return <li key={index}>{url ? <>Open <a href={url} target="_blank" rel="noopener noreferrer">{url}</a></> : step}</li>; })}</ol>}
    <p className="muted human-kind">{row.decision} · asked by {row.request.requestedBy}</p>
    {refusal ? <div className="login-actions"><p className="muted">This session cannot answer it: {shortShas(refusal)}.</p>{signIn && <button type="button" onClick={signIn}>{signInAction}</button>}</div> : <>
      {choices.length > 0 && <form onSubmit={event => { event.preventDefault(); if (recommended && ready(recommended)) choose(recommended); }}>
        {choices.some(choice => choice.input === 'secret') && <label>Value to provide (sealed to the requesting host, never stored as typed)<input type="password" autoComplete="off" value={secret} onChange={event => setSecret(event.target.value)}/></label>}
        {choices.some(choice => choice.note) && <textarea aria-label={`Note for ${row.work}`} placeholder="Note (optional; needed for a choice ending in …)" value={note} onChange={event => setNote(event.target.value)} rows={2}/>}
        {check && <label>Photo (optional)<input type="file" accept="image/png,image/jpeg" onChange={event => choosePhoto(event.target.files?.[0] ?? null)}/></label>}
        {photoRead === 'failed' && <p role="alert" className="muted">That photo could not be read. Choose it again or clear it to answer.</p>}
        {/* The shared wrapping action row: buttons wrap at any width, down to 375 px. */}
        <div className="pulse-actions human-choices">{choices.map(choice => <button key={choice.label} type={choice === recommended ? 'submit' : 'button'} className={choice.declines ? 'text-button' : undefined}
          data-preselected={choice === recommended || undefined} aria-pressed={choice === recommended ? true : undefined} autoFocus={choice === recommended} disabled={!ready(choice)}
          onClick={event => { event.preventDefault(); choose(choice); }}>{choice === recommended && <strong>Recommended: </strong>}{choice.label}</button>)}</div>
      </form>}
      {!check && <details className="own-words" open={choices.length === 0}><summary className="muted">{choices.length ? 'Or answer in your own words' : 'Answer'}</summary><form onSubmit={event => { event.preventDefault(); submit(post.body); }}>
        <textarea aria-label={`${post.field === 'reason' ? 'Reason' : 'Answer'} for ${row.work}`} placeholder="What you decided or provided, in words the next worker can act on…" value={text} onChange={event => setText(event.target.value)} rows={3}/>
        <div className="list-tools"><button type="submit" disabled={busy || !text.trim()}>{post.submit}</button>
          {post.decline && <button type="button" className="text-button" disabled={busy || !text.trim()} onClick={() => submit(post.decline!.body)}>{post.decline.submit}</button>}</div>
      </form></details>}
    </>}
    <details className="agent-details"><summary className="muted">Details for agents</summary>
      <dl><dt>Needed</dt><dd>{shortShas(row.request.needed)}</dd><dt>Reason</dt><dd>{shortShas(row.request.reason)}</dd>
        {!refusal && <><dt>From a terminal</dt><dd><code>{row.answer.cli}</code></dd></>}</dl>
    </details>
  </div>;
}
