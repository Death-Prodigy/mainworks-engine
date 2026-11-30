import type { z } from 'zod';
import type { humanChoiceSchema } from '../model-boundary/human-request.js';
import { hostDoableAsk, hostDoableRefusal, HostDoableAsk, parkRefusal as classifiedParkRefusal } from './park-refusal.js';
import type { HumanAnswer } from './human-answer.js';
import { type Work } from './work.js';
import { humanProofRows } from './human-proof.js';
import { hostsNeedingOwnerAdd, type HostOwnerAddEntry } from './loop-presence.js';
// ------------------------------------------------------------
// Decisions only a human may make, as typed state (GY-89).
//
// Agents decide everything except three things: goals and priorities, spending money or opening
// third-party accounts, and issuing credentials to people. Reaching one records a typed request —
// which of the three, why, and the exact thing needed — and that one transaction ends the
// attempt's lease and parks the item: the request is listed for the human with how long it has
// waited and how to answer it, and the answer returns the item to the loop, which dispatches it.
// ------------------------------------------------------------

export const humanDecisionKinds = ['goals-and-priorities', 'money-or-accounts', 'credentials-for-people'] as const;
export type HumanDecisionKind = typeof humanDecisionKinds[number];
/** Each kind is one of the three decisions the operator keeps (master.ts `humanOnlyDecisions`), in the same words. */
export const humanDecisionLabel = {
  'goals-and-priorities': 'goals and priorities',
  'money-or-accounts': 'spending money or opening third-party accounts',
  'credentials-for-people': 'issuing credentials to people',
} as const satisfies Record<HumanDecisionKind, string>;
export type HumanChoice = z.infer<typeof humanChoiceSchema>;
/** Bare labels that say nothing of what changes (GY-3598): refused on park and banned on state-changing buttons. */
const bannedBareChoiceLabels = ['Approve', 'Decline', 'Decide', 'Confirm', 'OK', 'Yes', 'No', 'Go ahead as asked', 'Go ahead differently'] as const;
const bannedChoiceSet = new Set(bannedBareChoiceLabels.map(label => label.toLowerCase()));
const isGenericChoiceLabel = (label: string) => bannedChoiceSet.has(label.trim().replace(/[….:]+$/, '').toLowerCase());
export function genericChoiceIssues(choices?: readonly Pick<HumanChoice, 'label'>[] | null): string[] {
  return (choices ?? []).filter(choice => isGenericChoiceLabel(choice.label))
    .map(choice => `Choice "${choice.label}" is too generic: name both verb and object (for example "Hold this task" or "Approve 2 more seats")`);
}
const decline: HumanChoice = { id: 'decline', label: 'Decline this request', outcome: 'declined', input: 'none' };
/** The choices a request offers when its requester named none: one per kind, always ending with Decline this request. */
export function defaultChoices(kind: HumanDecisionKind, sealed = false): HumanChoice[] {
  // An account or spend is approved or set up in words (GY-1395): a bare Approve resumed GY-1384 with nothing
  // provided, and the resumed worker could only ask again.
  if (kind === 'money-or-accounts') return [{ id: 'approve', label: 'Approve, saying what you approved or set up…', outcome: 'provided', input: 'text' }, { id: 'approve-other', label: 'Approve with a different cap…', outcome: 'provided', input: 'text' }, decline];
  if (kind === 'credentials-for-people') return [sealed ? { id: 'provide', label: 'Provide credential now', outcome: 'provided', input: 'secret' } : { id: 'provided', label: 'Provided credential', outcome: 'provided', input: 'text' }, decline];
  return [{ id: 'agree', label: 'Approve this plan', outcome: 'provided', input: 'none' }, { id: 'differently', label: 'Change this plan…', outcome: 'provided', input: 'text' }, decline];
}
/** The choices a request carries: the requester's, with Decline added when they left it out, or the kind's defaults. */
export function requestChoices(request: { kind: HumanDecisionKind; choices?: HumanChoice[] | null; sealTo?: string | null }): HumanChoice[] {
  const named = request.choices?.length ? request.choices : defaultChoices(request.kind, !!request.sealTo);
  return named.some(choice => choice.outcome === 'declined') ? named : [...named, decline];
}
/** What a request's recommendation misses (GY-1410), naming the field; empty when it has one: the choice recommended or the safest way to obtain a value, plus WHY. A request with choices names one by its label; a value request may advise freely. */
export function recommendationIssues(data: { kind?: HumanDecisionKind; choices?: HumanChoice[] | null; sealTo?: string | null; recommendation?: string; why?: string }): string[] {
  const choices = data.kind ? requestChoices({ kind: data.kind, choices: data.choices, sealTo: data.sealTo }) : [];
  const valueRequest = choices.some(choice => choice.input === 'secret') || choices.every(choice => choice.outcome === 'declined' || choice.input !== 'none');
  const unnamed = data.kind && data.recommendation?.trim() && !valueRequest && !recommendedChoice({ ...data, kind: data.kind });
  return [
    ...(data.recommendation?.trim() ? [] : ['A park needs RECOMMEND (field recommendation): the choice you recommend, or the safest way to obtain the value asked for']),
    ...(unnamed ? [`A park with choices needs RECOMMEND (field recommendation) to name one by its label: ${choices.map(choice => `"${choice.label}"`).join(', ')}`] : []),
    ...(data.why?.trim() ? [] : ['A park needs WHY (field why): one plain sentence of why you recommend it']),
  ];
}
/** The id of the choice a request's recommendation names, by label or id, or null when it names none. */
function recommendedChoice(request: { kind: HumanDecisionKind; choices?: HumanChoice[] | null; sealTo?: string | null; recommendation?: string | null }): string | null {
  const key = (words: string) => words.trim().replace(/[….:]+$/, '').toLowerCase();
  const advice = request.recommendation ? key(request.recommendation) : null;
  return advice ? requestChoices(request).find(choice => key(choice.id) === advice || key(choice.label) === advice)?.id ?? null : null;
}
// The park-refusal classifier (GY-1395, GY-1416, GY-1692) lives in park-refusal.ts; `parkRefusal` here refuses a criterion-rewrite question first (GY-1816).
export { hostDoableAsk, hostDoableRefusal, type HostDoableAsk };

/** GY-1818: per sentence, any order — is a requirements object named, and does a change operation target it. */
const criterionId = /\bAC-\d+\b/i, criterionName = /\b(?:acceptance\s+)?criteri(?:a|on)\b|\brequirements?\b/i, itemKey = /\bGY-\d+\b/i, testsReference = /\btests?\/\S*|\b(?:tests?|assertions?|suites?)\b/i,
  requirementsObject = (sentence: string) => criterionId.test(sentence) || criterionName.test(sentence) || (itemKey.test(sentence) && testsReference.test(sentence)),
  /** GY-1819: the bare noun alone (no AC-N, criteria word or key with tests) names the rewrite as work, not the requirements. */
  bareNounOnly = (sentence: string) => !criterionId.test(sentence) && !/\b(?:acceptance\s+)?criteri(?:a|on)\b/i.test(sentence) && !(itemKey.test(sentence) && testsReference.test(sentence));
const changeStems = String.raw`rewrit|revis|revers|updat|amend|chang|edit|delet|remov|reconcil|match|align|weaken|relax|soften|narrow|merg|replac|drop`, keyStems = 'match|align|reconcil|revers|revert',
  changeNoun = /\b(?:AC-\d+|criteri(?:a|on)|requirements?)(?:'s)?\s+(?:rewrit\w*|revis\w*|updat\w*|amend\w*|chang\w*|edit\w*|delet\w*|remov\w*|reconcil\w*|align\w*|weaken\w*|relax\w*|narrow\w*|revers\w*|merg\w*|replac\w*|drops?)\b/i,
  /** GY-1819: the change word is a noun only before a predicate of its own ("rewrite lands"); clause end or an object's opening word leaves it the verb ("drop this clause"). */
  objectOpening = String.raw`(?:the|a|an|this|that|these|those|its|his|her|hers|their|theirs|our|ours|your|yours|my|mine|it|them|us|him|me|you|we|they|he|she|i|one|all|every|each|any|some|both|either|neither|no|none|more|most|less|least|several|many|much|few|other|another|such|what|which|who|whom|whose|\d\w*|to|so|as|than|and|or|but|nor|yet|because|when|whenever|where|while|whilst|if|unless|although|though|since|for|with|without|in|into|onto|on|at|by|from|of|off|over|under|up|down|out|about|across|through|via|per|toward|towards|against|around|between|among|within|beyond|along|like|AC-\d+|GY-\d+|tests?\/\S*|(?:acceptance\s+)?criteri(?:a|on)|requirements?)`,
  ownPredicate = String.raw`(?=\s+(?:\w+ly\s+)*(?!${objectOpening}(?![\w/-])|\w+ly\b)[a-z]\w*)`;
/** Verb and object in one clause, either order, across only determiners, auxiliaries, -ly words or a scoping qualifier, never "to"; a key only of alignment or reversal; an aligned tests/ path beside a key. */
const auxiliaries = String.raw`(?:should|shall|may|might|must|can|could|would|will|needs?|needed|is|are|was|were|be|been|being|gets?|got|has|have|had|to|not|never|no longer|also|still|instead|now|again|once)`,
  verbThenObject = new RegExp(String.raw`\b(?:${changeStems})\w*(?:(?:\s+|,\s*)(?:the|a|an|its|their|our|your|this|that|these|those|another|each|acceptance|\w+ly))*(?:\s+|,\s*)(?:acceptance\s+)?(?:AC-\d+|criteri(?:a|on)|requirements?)(?:'s)?\b|\b(?:${keyStems})\w*(?:\s+(?:the|\w+ly))*\s+GY-\d+`, 'gi');
const qualifier = String.raw`(?:\s+(?:for|in|of|on|under|about|within|at)(?:\s+[\w'-]+){1,4}?(?=(?:\s+|,\s*)${auxiliaries}\b))?`,
  objectThenVerb = new RegExp(String.raw`\b(?:AC-\d+|criteri(?:a|on)|requirements?)(?:'s)?${qualifier}(?:(?:\s+|,\s*)${auxiliaries}\b|\s+\w+ly)*(?:\s+|,\s*)(?:${changeStems})\w*`, 'gi'),
  keyThenVerb = new RegExp(String.raw`\bGY-\d+(?:'s)?(?:(?:\s+|,\s*)${auxiliaries}\b|\s+\w+ly)*(?:\s+|,\s*)(?:is|are|was|were|be|been|being|gets?|got)\b(?:(?:\s+|,\s*)${auxiliaries}\b|\s+\w+ly)*(?:\s+|,\s*)(?:${keyStems})\w*`, 'gi'),
  pathAligned = new RegExp(String.raw`\b(?:match|align|reconcil)\w*(?:(?:\s+|,\s*)(?:the|a|an|its|their|our|your|this|that|these|those|each|\w+ly))*(?:\s+|,\s*)tests?\/\S+|\btests?\/\S+(?:(?:\s+|,\s*)${auxiliaries}\b|\s+\w+ly)*(?:\s+|,\s*)(?:match|align|reconcil)\w*`, 'gi');
/** "the tests that match GY-1700" names tests, aligns nothing. A change-noun is scheduled only by a predicate tied to an ordering relation, never a need. */
const namedNotAligned = /\b(?:match|align|reconcil)\w*(?:ing|ed)(?=\s+(?:tests?|assertions?|suites?)\b(?!\/))|(?<=\b(?:tests?|assertions?|suites?)\s+(?:that|which)\s+)(?:match|align|reconcil)\w*(?:\s+GY-\d+(?:'s)?)?/gi,
  scheduledChange = new RegExp(String.raw`${changeNoun.source}(?:\s+(?:should|shall|may|might|must|can|could|would|will|is|are|was|were|be|been|being|gets?|got|has|have|had|also|still|now|\w+ly))*\s+(?:(?:preced|follow)\w*\s+\w|(?!(?:to|needs?|needed|requires?|required|necessary|wanted)\b)\w+(?:\s+\w+ly)?\s+(?:before|after|until|till|first|then|next|last|later|earlier|sooner|above|below|behind|ahead\s+of)\b(?!,?\s+(?:or|and)\s+(?:the|a|an|its|this|that|these|those)\b))`, 'gi');
/** A negated change asks only in a question, from the last clause break (although/though/but too, GY-1819). A sentence asks when it targets a requirements object or names unscheduled change work. */
const question = (sentence: string) => /\?|\b(?:whether|if)\b/i.test(sentence) || /^(?:should|shall|may|might|must|can|could|would|will|do|does|did|is|are|was|were|has|have)\b/i.test(sentence.trim()),
  verbChain = (text: string, end: number) => { const before = text.slice(0, end), lower = before.toLowerCase(); return before.slice(1 + Math.max(...[',', ';', ' but ', ' although ', ' though ', ' so ', ' and ', ' or '].map(boundary => lower.lastIndexOf(boundary)))); };
const requirementsQuestion = (text: string) => (text.match(/(?:[^.;\n?]|\.(?=\S))+\??/g) ?? []).some(sentence => {
  const asked = sentence.replace(new RegExp(changeNoun.source + ownPredicate, 'gi'), 'work').replace(namedNotAligned, '');
  const targeted = [...asked.matchAll(verbThenObject), ...asked.matchAll(objectThenVerb), ...asked.matchAll(keyThenVerb), ...asked.matchAll(pathAligned)].some(found => !/\b(?:not|never|no longer)\b/i.test(`${found[0]} ${verbChain(asked, found.index!)}`) || question(sentence));
  return requirementsObject(sentence) && (targeted || !bareNounOnly(sentence) && changeNoun.test(sentence.replace(scheduledChange, 'work'))); });
/** A park's own words: the kind it claims, and every text the human would read. */
export interface ParkQuestion { kind?: string; needed: string; ask?: string | null; reason?: string | null }
/** Why a goals-and-priorities park asks a criterion rewrite (GY-1816, GY-1818, GY-1819), or null: the master applies rewrites. */
export function requirementsQuestionRefusal(data: ParkQuestion): string | null {
  if (data.kind !== 'goals-and-priorities') return null;
  const questioned = [data.ask, data.needed, data.reason].some(text => !!text?.trim() && requirementsQuestion(text));
  return questioned ? 'Not a human-only decision: the request asks whether this item\'s criteria are rewritten, revised or matched to another item\'s tests — a requirements decision, never the human\'s. Agent route: record the conflict with `mainworks blocked GY-N EPOCH REASON`, so the master revises the requirements (`mainworks master requirements GY-N FILE REASON`); the item never parks.' : null;
}
/** The park refusals in the order they fire: a criterion-rewrite question first (GY-1816), then the classifier's own (GY-1395, GY-1416, GY-1692). */
export const parkRefusal = (data: ParkQuestion): string | null => requirementsQuestionRefusal(data) ?? classifiedParkRefusal(data);

/** The fields every request only a human may answer carries, whatever raised it: the exact thing
 * needed, why, who asked, and when. A park request and an approval the server takes only from the
 * operator's own credential share them, so the list, page and CLI read one shape (GY-102).
 */
interface HumanOnlyRequest {
  id: string; kind: string; reason: string; needed: string;
  requestedBy: string; epoch: number; at: string;
  /** The short note the card leads with (GY-1408); absent on older requests, which lead with `needed`'s first sentence (`humanAsk`). */
  ask?: string | null; steps?: string[] | null; why?: string | null;
  /** What the requester recommends (GY-1410), shown first with `why`; absent only on requests recorded before it was required. */
  recommendation?: string | null;
}
export interface HumanRequest extends HumanOnlyRequest {
  kind: HumanDecisionKind;
  choices?: HumanChoice[];
  sealTo?: string | null;
  answer?: HumanAnswer | null;
}
export const retainedHumanRequests = 20;

/** The blocker a parked item carries, and the prefix the answer clears it by. */
export const humanRequestBlocker = 'Waiting on a human-only decision';
/** How dispatch's refusal of an item parked on a human opens (assertDispatchable): a designed wait whose text names the answer that resumes it. */
export const dispatchHumanWait = 'Dispatch waits on a human-only decision';
export const describeHumanRequest = (request: Pick<HumanRequest, 'kind' | 'needed'>) => `${humanRequestBlocker} (${humanDecisionLabel[request.kind]}): ${request.needed}`;
export const parkedOnHuman = (work: { humanRequest?: HumanRequest | null }) => !!work.humanRequest && !work.humanRequest.answer;

/** How to answer, exactly as the list and `master status` print it. */
export const answerCommand = (key: string, request: Pick<HumanRequest, 'id'>) => `mainworks answer ${key} ${request.id} ANSWER`;
const declineCommand = (key: string, request: Pick<HumanRequest, 'id'>) => `mainworks answer ${key} ${request.id} --decline REASON`;

/** One button on a card (GY-738): the whole body it posts, whether it asks for words or a secret, and the field an optional note goes in (null when it takes none). */
export interface HumanOnlyChoice { label: string; input: HumanChoice['input']; declines: boolean; body: Record<string, unknown>; note: string | null; recommended?: boolean }
/** The choices with the recommended one first (GY-1410). */
export const recommendedFirst = (choices: readonly HumanOnlyChoice[]) => [...choices.filter(choice => choice.recommended), ...choices.filter(choice => !choice.recommended)];
/** How the operator answers one request from the page: the command posted to, the body's fixed fields, the field
 * their words go in, and a refusing answer. The command lines beside the form are equivalents, never the way to answer (GY-102). */
export interface HumanOnlyPost { command: string; body: Record<string, unknown>; field: string; submit: string; decline: { body: Record<string, unknown>; submit: string } | null }
export interface HumanRequestRow {
  /** The rule that raised it (`humanOnlyRules`); the page asks that rule whether this session may answer. */
  rule: string;
  work: string; id: string; title: string; request: HumanOnlyRequest;
  waitedMs: number; decision: string;
  /** What an agent identity is told when it attempts this, in the server's own words. */
  refusal: string;
  /** The ready-made answers, one button each, posted to `answer.post.command`: the primary way to answer. */
  choices?: HumanOnlyChoice[];
  answer: { cli: string; decline: string; dashboard: string; api: string; post: HumanOnlyPost };
}
/** Every open human-only request, longest wait first: the human-facing list. */
export function openHumanRequests(work: readonly { id: string; key: string; title: string; stage: string; humanRequest?: HumanRequest | null }[], now: number): HumanRequestRow[] {
  return work.filter(item => item.stage !== 'done' && parkedOnHuman(item)).map(item => {
    const request = item.humanRequest!, recommended = recommendedChoice(request);
    return {
      rule: parkRule.kind, work: item.key, id: item.id, title: item.title, request,
      waitedMs: Math.max(0, now - Date.parse(request.at)), decision: humanDecisionLabel[request.kind],
      refusal: parkRule.refuse({ id: 'an agent identity', role: 'operator-agent', sessionKind: 'ai' })!,
      choices: recommendedFirst(requestChoices(request).map(choice => ({ label: choice.label, input: choice.input, declines: choice.outcome === 'declined', body: { request: request.id, choice: choice.id }, note: 'note', recommended: choice.id === recommended }))),
      answer: { cli: answerCommand(item.key, request), decline: declineCommand(item.key, request), dashboard: 'Work → Needs you → Answer', api: `POST /api/work/${item.key}/answer {"request":"${request.id}","answer":"…"}`,
        post: { command: 'answer', body: { request: request.id, outcome: 'provided' }, field: 'answer', submit: `Answer and resume ${item.key}`,
          decline: { body: { request: request.id, outcome: 'declined' }, submit: 'Decline this request' } } },
    };
  }).sort((a, b) => b.waitedMs - a.waitedMs);
}

// The human surface (GY-102). Every action the server takes from the operator's own credential is a rule here — what the server refuses an agent
// identity, and how to find its open instances. The page, the CLI list and `GET /api/human-requests` render this table and
// nothing else, so a rule added here is listed for the human without a second change, and none is silently absent.
// GY-3394: the surface is the owner's alone — the three decisions and the person's own real-world
// checks. Everything an agent identity may run stays off it, blockers included: those are the
// Master's (the Master page and master status attention carry them).

/** A session as a rule judges it: the identity, the role it holds, and the kind of session it declared. */
export interface HumanOnlyActor { id?: string; role?: string | null; sessionKind?: string | null }
/** Undeclared is reported as undeclared: an unlabelled session is never treated as human (delegation.ts `sessionKind`). */
const declaredKind = (actor: HumanOnlyActor) => actor.sessionKind ?? 'undeclared';

/** One item as the rules read it. */
export interface HumanOnlySubject { work: Work }
export interface HumanOnlyRule {
  /** Stable name, carried on every row the rule raises. */
  kind: string;
  /** Why this session may not answer one of these, or null when it may: the refusal the server raises. */
  refuse(actor: HumanOnlyActor, ownerSaid?: string): string | null;
  /** Every open instance of this rule on one item. */
  open(subject: HumanOnlySubject, now: number): HumanRequestRow[];
}

const canRelayHumanAnswer = (actor: HumanOnlyActor) =>
  actor.role === 'operator-agent' || actor.role === 'coordinator' || (actor.role === 'admin' && declaredKind(actor) === 'ai');

/**
 * A decision only a human may make, parked by the worker that reached it: the server refuses an
 * answer unless the human gives it directly or a Lead identity (operator-agent, coordinator or ai
 * admin) records the owner’s own words.
 */
export const parkRule: HumanOnlyRule = {
  kind: 'human-request',
  refuse: (actor, ownerSaid) => {
    if (actor.role === 'admin' && declaredKind(actor) === 'human') return null;
    if (ownerSaid?.trim()) {
      if (canRelayHumanAnswer(actor)) return null;
      return actor.role === 'admin'
        ? `A human-only request needs a declared human or ai session; ${actor.id} is ${declaredKind(actor)} (role admin)`
        : `Role ${actor.role ?? 'unknown'} may not relay the owner's answer; only operator-agent, coordinator or admin (ai) may`;
    }
    if (actor.role === 'admin') return `A human-only request needs a declared human session; ${actor.id} is ${declaredKind(actor)}; relay the owner with --owner-said`;
    return canRelayHumanAnswer(actor)
      ? 'Only the human operator answers a human-only request; an agent relays the owner with --owner-said'
      : `Only the human operator answers a human-only request; role ${actor.role ?? 'unknown'} may not relay — only operator-agent, coordinator or admin (ai) may`;
  },
  open: (subject, now) => openHumanRequests([subject.work], now),
};

/** A real-world check: the person’s observation may also be relayed in their own words. */
export const humanProofRule: HumanOnlyRule = {
  kind: 'human-proof',
  refuse: parkRule.refuse,
  open: (subject, now) => humanProofRows(subject.work, parkRule.refuse({ id: 'an agent identity', role: 'operator-agent', sessionKind: 'ai' })!, now),
};

// GY-3280 once raised a worker blocker nobody cleared for 30 minutes here, for the owner. The
// owner direction of 2026-11-15 (GY-3394) retires that: a blocker is the Master's, however long it
// has stood — it stays on the Master page and in master status attention, never on Needs you.

/**
 * GY-4029: an attention action only the master answers, on an item where the loop recorded after
 * the action that no account can run the master: the owner answers it with a note on the item.
 */
export const unservedAttentionRule: HumanOnlyRule = {
  kind: 'unserved-attention',
  refuse: parkRule.refuse,
  open: ({ work }, now) => {
    const spent = work.capacity?.spent?.find(entry => entry.role === 'master');
    if (!spent) return [];
    return (work.actionQueue?.actions ?? []).filter(action => action.kind === 'attention' && action.state === 'pending' && !action.claim && action.requestedAt <= spent.at).map(action => {
      const needed = action.inputs.kind === 'attention' ? action.inputs.detail : action.reason;
      return {
        rule: 'unserved-attention', work: work.key, id: work.id, title: work.title,
        request: { id: action.id, kind: 'attention', epoch: work.epoch, at: action.requestedAt, requestedBy: action.requestedBy, needed,
          reason: `No agent account can run the master to answer it: ${spent.accounts.map(account => account.reason).join('; ')}`,
          why: 'Your note goes on the item; the next session that works on it reads it.' },
        waitedMs: Math.max(0, now - Date.parse(action.requestedAt)), decision: 'an answer no agent can give',
        refusal: parkRule.refuse({ id: 'an agent identity', role: 'operator-agent', sessionKind: 'ai' })!,
        choices: [{ label: 'Answer with a note…', input: 'text' as const, declines: false, body: { type: 'note' }, note: null }],
        answer: { cli: `POST /api/work/${work.key}/request {"type":"note","reason":"…"}`, decline: '', dashboard: 'Work → Needs you', api: `POST /api/work/${work.key}/request`,
          post: { command: 'request', body: { type: 'note' }, field: 'reason', submit: `Add the answer to ${work.key}`, decline: null } },
      };
    });
  },
};

/**
 * Every rule, in the order the surface lists them. Enforcement reads this table and so does the
 * page: adding a rule here is the one change a new human-only action needs.
 */
const humanOnlyRules: HumanOnlyRule[] = [parkRule, humanProofRule, unservedAttentionRule];
const humanOnlyRule = (kind: string, rules: readonly HumanOnlyRule[] = humanOnlyRules) => rules.find(rule => rule.kind === kind) ?? null;

/** GY-4278, GY-4345: the row a build machine raises when its old helper cannot update itself: not an item's, so the table above does not hold it. */
export const hostOwnerAddKind = 'host-owner-add';
const hostOwnerAddRefusal = 'Only the owner runs it: it takes the machine\'s sudo password once';
/** GY-4345: one Needs-you row per build machine whose helper cannot self-update, naming the machine and the exact host add command. */
export function hostOwnerAddRows(entries: readonly HostOwnerAddEntry[], now: number): HumanRequestRow[] {
  return entries.map(entry => {
    const at = entry.since ?? new Date(now).toISOString();
    return {
      rule: hostOwnerAddKind, work: entry.machine, id: `${hostOwnerAddKind}:${entry.machine}`, title: `Update ${entry.machine}'s host helper`,
      request: { id: `${hostOwnerAddKind}:${entry.machine}`, kind: hostOwnerAddKind, at, requestedBy: 'the master loop', epoch: 0, needed: entry.command,
        ask: `${entry.machine} runs an old host helper that cannot update itself.`, reason: `${entry.host} cannot take the helper update the loop sends it, and the loop cannot run sudo there.`,
        why: 'It takes the machine\'s sudo password once.', recommendation: entry.command },
      waitedMs: Math.max(0, now - Date.parse(at)), decision: 'sudo password once', refusal: hostOwnerAddRefusal, choices: [],
      answer: { cli: entry.command, decline: '', dashboard: 'Needs you', api: '', post: { command: 'host', body: {}, field: 'reason', submit: entry.command, decline: null } },
    };
  });
}
/** Every open human-only request and every machine waiting on its owner, longest wait first: what `/api/status` carries as `humanOnly`. */
export function humanOnlyRows(subjects: readonly HumanOnlySubject[], hosts: Parameters<typeof hostsNeedingOwnerAdd>[0], now: number, rules: readonly HumanOnlyRule[] = humanOnlyRules): HumanRequestRow[] {
  return [...openHumanOnly(subjects, now, rules), ...hostOwnerAddRows(hostsNeedingOwnerAdd(hosts), now)].sort((a, b) => b.waitedMs - a.waitedMs);
}
/** GY-4345: the rows bound to an item, for the surfaces that answer a request (a machine's row is run in a terminal, not answered). */
export const itemHumanOnlyRows = (rows: readonly HumanRequestRow[]): HumanRequestRow[] => rows.filter(row => row.rule !== hostOwnerAddKind);
/**
 * Why this session may not answer a row of that rule, or null when it may. A rule this reader
 * does not know refuses: a client older than the server that raised the row must not offer a
 * form for a refusal it cannot state.
 */
export function humanOnlyRefusal(kind: string, actor: HumanOnlyActor, rules: readonly HumanOnlyRule[] = humanOnlyRules, ownerSaid?: string): string | null {
  const rule = humanOnlyRule(kind, rules);
  return rule ? rule.refuse(actor, ownerSaid) : `No ${kind} rule is known here; reload before answering it`;
}
/** Every open human-only action, longest wait first: the whole human-facing surface. */
export function openHumanOnly(subjects: readonly HumanOnlySubject[], now: number, rules: readonly HumanOnlyRule[] = humanOnlyRules): HumanRequestRow[] {
  return subjects.filter(subject => subject.work.stage !== 'done')
    .flatMap(subject => rules.flatMap(rule => rule.open(subject, now)))
    .sort((a, b) => b.waitedMs - a.waitedMs);
}

export const humanOnlyDecisions = ['goals and priorities', 'spending money or opening third-party accounts', 'issuing credentials to people'] as const;
