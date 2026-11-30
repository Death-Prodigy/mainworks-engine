/**
 * The coordination view's document, built in SQL (GY-185, GY-203).
 *
 * `coordinationWork` (src/server/work-view.ts) is the rule; this is its SQL form, applied before a
 * document leaves the database so the histories it bounds are never loaded whole. The same builder
 * serves two readers: `Store.coordinationSnapshot`, over a live item's stored document, and the
 * work index's projection function (src/store/tables/work-index.ts), which stores a settled
 * delivery's summary at write time so the snapshot never reads that document at all.
 *
 * Every fragment reads the document as `d.document`, which the reader selects through `detoasted`.
 */

/**
 * A document expression read from storage once. A stored document is a TOAST
 * pointer, and every `d.document->` in the fragments below — dozens per row, some inside a per-element
 * filter — would decompress the whole document again: a 100-item snapshot spent seconds doing
 * that. Concatenating an empty object materializes it; select it in a subquery with `OFFSET 0`,
 * which keeps the planner from inlining the expression back into each reference.
 */
export const detoasted = (document: string) => `(${document} || '{}'::jsonb)`;

/**
 * The history each live coordination-view document keeps, the attempt records each of its resolved
 * action rows keeps, and the finished sessions it keeps beside its running ones: the SQL side of
 * `coordinationHistoryLimit`, `coordinationRecordLimit` and `coordinationSessionLimit` in
 * src/server/work-view.ts, which must stay equal to them.
 */
export const coordinationTail = 20, coordinationRecords = 3, coordinationSessions = 5;
const array = (path: string) => `(CASE WHEN jsonb_typeof(${path}) = 'array' THEN ${path} ELSE '[]'::jsonb END)`;
/**
 * The last `keep` entries of the array at `path`, each passed through `each` (which reads it as `<as>.entry`).
 * The array is read once (`OFFSET 0`): a length in the WHERE extracted it again for every element (GY-4058).
 */
const tail = (path: string, keep: number, each = (entry: string) => entry, as = 't') => `(SELECT COALESCE(jsonb_agg(${each(`${as}.entry`)} ORDER BY ${as}.position), '[]'::jsonb) FROM (SELECT ${array(path)} AS list OFFSET 0) ${as}_list CROSS JOIN LATERAL jsonb_array_elements(${as}_list.list) WITH ORDINALITY AS ${as}(entry, position) WHERE ${as}.position > jsonb_array_length(${as}_list.list) - ${keep})`;
/** A resolved action row with only its most recent attempt records. */
const resolvedRow = (row: string) => `CASE WHEN jsonb_typeof(${row}->'history') = 'array' THEN jsonb_set(${row}, '{history}', ${tail(`${row}->'history'`, coordinationRecords, entry => entry, 'records')}) ELSE ${row} END`;
const length = (path: string) => `(CASE WHEN jsonb_typeof(${path}) = 'array' THEN jsonb_array_length(${path}) ELSE 0 END)`;
const object = (path: string) => `jsonb_typeof(${path}) = 'object'`;
const absent = (path: string) => `COALESCE(jsonb_typeof(${path}), 'null') NOT IN ('object', 'array')`;
const running = (entry: string) => `${entry}->>'state' = 'running'`;

/**
 * A delivery nothing is owed for any more: done, with no next action, no queue entry, no lease,
 * no action row and no running session. The SQL form of `deliverySettled`
 * in src/server/work-view.ts; the two must agree, and tests/store-locks.test.ts holds them to it.
 */
export const settledSql = `COALESCE(d.document->>'stage' = 'done' AND ${absent("d.document->'nextAction'")} AND ${absent("d.document->'queue'")} AND ${absent("d.document->'lease'")}
  AND ${length("d.document->'actionQueue'->'actions'")} = 0
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${array("d.document->'sessions'")}) AS s(entry) WHERE ${running('s.entry')}), false)`;

/**
 * What makes an evidence record one the coordination view can still consult, gathered once per
 * document as the lateral `r` from one read of its top-level fields (each `d.document->` detoasts
 * the whole document again): the candidate's head and base, the heads the open review, the open
 * producer requests and the `keep` most recent dispatch requests name, and the records a carry
 * decision on the queue's tip or the base refresh carried.
 */
export const coordinationRelevance = (keep: number) => `LATERAL jsonb_to_record(d.document) AS f(candidate jsonb, "autoDispatch" jsonb, queue jsonb, "baseRefresh" jsonb)
  CROSS JOIN LATERAL (SELECT f.candidate->>'sha' AS head, f.candidate->>'baseSha' AS base,
    ARRAY(SELECT f."autoDispatch"->'review'->>'sha'
      UNION SELECT p.request->>'sha' FROM jsonb_array_elements(${array(`f."autoDispatch"->'producers'`)}) AS p(request)
      UNION SELECT h.request->>'sha' FROM jsonb_array_elements(${tail(`f."autoDispatch"->'history'`, keep)}) AS h(request)) AS requested,
    ARRAY(SELECT c.carried->>'evidenceId' FROM jsonb_array_elements(${array("f.queue->'speculation'->'carry'->'evidence'")} || ${array(`f."baseRefresh"->'carry'->'evidence'`)}) AS c(carried)
      WHERE c.carried->'carried' = 'true'::jsonb) AS carried) AS r`;
/**
 * The evidence records the coordination view keeps, decided in SQL so a long history of superseded
 * heads never leaves the database: those on the candidate's exact head and base, those a carry
 * decision carried, those on a head a request names, the parent's own `manual:post-deploy/*` evidence on any release (the readings step passes the
 * summary to the release filer, which reads whether the serving release already carries a passing
 * record), and the loop's own post-deploy readings
 * (`reading`, GY-1779: bound to the serving release of an item that may carry no candidate, and
 * the one record the loop's readings step and `loopObservation` consult on the snapshot). The
 * view's own filter then applies the exact rule (which carry applies to the candidate), so this
 * keeps a superset of what it keeps; it keeps the readings and post-deploy records as they are here,
 * or the loop never sees a reading recorded by hand (GY-1820).
 */
const relevantEvidence = `((entry->>'sha' = r.head AND entry->>'baseSha' IS NOT DISTINCT FROM r.base)
    OR entry->>'id' = ANY(r.carried) OR entry->>'sha' = ANY(r.requested) OR ${object("entry->'reading'")}
    OR entry->>'proof' LIKE 'manual:post-deploy/%' OR entry->>'proof' LIKE 'manual:docs-updated/%'
    OR (entry->>'sha' = r.head AND entry->>'proof' LIKE 'human:%'))`;

/**
 * One document as the coordination view reads it: the pipeline timeline dropped, its rework-round
 * count kept as `reworkRounds` (the review-round cap reads it, GY-1389; a settled delivery keeps
 * none) and its last attempt's end kept as `attemptEnd` (the loop preserves an attempt ended by a
 * lapsed lease on that reading, GY-2956), the observation
 * without its per-file scope comparison, only the evidence records a coordinator decision can
 * still consult (read with `coordinationRelevance(keep)` joined as `r`), each without its
 * artifacts, scope digests and provenance, and the resolved dispatch requests, queue history and
 * resolved action rows cut to their `keep` most recent entries (each row to its last few attempt
 * records), and its running sessions with only the last few finished ones. A settled delivery
 * (`settled`, `keep` 0) keeps none of those histories and no finished session: nothing the loop
 * decides reads a finished delivery's history. What does read a delivery's finished sessions reads
 * the full snapshot instead — throughput attribution of coordination sessions and the session
 * summaries. A new reader of finished sessions belongs on the full snapshot, or must unsettle what it reads.
 */
// Keys are removed with one `- text[]`: each chained `- 'key'` rebuilt the whole document again (GY-4058).
export const coordinationDocument = ({ keep, settled }: { keep: number; settled: boolean }) => `d.document - '{pipeline,evidence,observation,queueHistory,actionQueue,autoDispatch,sessions}'::text[]
  ${settled ? '' : `|| CASE WHEN ${object("d.document->'pipeline'")} AND d.document->'pipeline' ? 'reworkRounds' THEN jsonb_build_object('reworkRounds', d.document->'pipeline'->'reworkRounds') ELSE '{}'::jsonb END
  || CASE WHEN ${object("d.document->'pipeline'")} AND jsonb_typeof(d.document->'pipeline'->'attempts') = 'array' THEN jsonb_build_object('attemptCount', jsonb_array_length(d.document->'pipeline'->'attempts')) ELSE '{}'::jsonb END
  || CASE WHEN jsonb_typeof(d.document->'pipeline'->'attempts') = 'array' AND jsonb_array_length(d.document->'pipeline'->'attempts') > 0 THEN jsonb_build_object('attemptEnd', jsonb_build_object('epoch', (d.document->'pipeline'->'attempts'->-1->>'epoch')::int, 'end', d.document->'pipeline'->'attempts'->-1->'end') || jsonb_strip_nulls(jsonb_build_object('endedAt', d.document->'pipeline'->'attempts'->-1->'endedAt', 'cause', d.document->'pipeline'->'attempts'->-1->'cause'))) ELSE '{}'::jsonb END`}
  || jsonb_build_object('evidence', (SELECT COALESCE(jsonb_agg(entry - '{artifacts,scopeFiles,provenance}'::text[] ORDER BY position), '[]'::jsonb) FROM jsonb_array_elements(${array("d.document->'evidence'")}) WITH ORDINALITY AS e(entry, position) WHERE ${relevantEvidence}))
  || CASE WHEN d.document ? 'observation' THEN jsonb_build_object('observation', CASE WHEN ${object("d.document->'observation'")} THEN (d.document->'observation') - 'scopeFiles' ELSE d.document->'observation' END) ELSE '{}'::jsonb END
  || CASE WHEN jsonb_typeof(d.document->'queueHistory') = 'array' THEN jsonb_build_object('queueHistory', ${tail("d.document->'queueHistory'", keep)}) ELSE '{}'::jsonb END
  || CASE WHEN ${object("d.document->'actionQueue'")} THEN jsonb_build_object('actionQueue', ((d.document->'actionQueue') - 'history') || jsonb_build_object('history', ${tail("d.document->'actionQueue'->'history'", keep, resolvedRow)})) ELSE '{}'::jsonb END
  || CASE WHEN ${object("d.document->'autoDispatch'")} THEN jsonb_build_object('autoDispatch', ((d.document->'autoDispatch') - 'history') || jsonb_build_object('history', ${tail("d.document->'autoDispatch'->'history'", keep)})) ELSE '{}'::jsonb END
  || CASE WHEN jsonb_typeof(d.document->'sessions') = 'array' THEN jsonb_build_object('sessions', (SELECT COALESCE(jsonb_agg(s.entry ORDER BY s.position), '[]'::jsonb) FROM jsonb_array_elements(d.document->'sessions') WITH ORDINALITY AS s(entry, position)
    WHERE ${running('s.entry')} OR s.position > jsonb_array_length(d.document->'sessions') - ${settled ? 0 : coordinationSessions})) ELSE '{}'::jsonb END`;
/** The live document's form, as `Store.coordinationSnapshot` selects it. */
export const coordinationDocumentSql = coordinationDocument({ keep: coordinationTail, settled: false });

/** What the SQL cut from each history, per item, so the view still says how much it left out. */
export interface CoordinationTrim { evidence: number; dispatchHistory: number; queueHistory: number; actionHistory: number; sessions: number }
/** The counts `coordinationDocument` cut, given the document it built as `kept` and what it keeps of each history. */
export const coordinationTrimSql = (kept: string, keep: number) => `jsonb_build_object(
  'evidence', ${length("d.document->'evidence'")} - ${length(`${kept}->'evidence'`)},
  'dispatchHistory', GREATEST(0, ${length("d.document->'autoDispatch'->'history'")} - ${keep}),
  'queueHistory', GREATEST(0, ${length("d.document->'queueHistory'")} - ${keep}),
  'actionHistory', GREATEST(0, ${length("d.document->'actionQueue'->'history'")} - ${keep}),
  'sessions', ${length("d.document->'sessions'")} - ${length(`${kept}->'sessions'`)})`;

/**
 * Every row's version and settled flag, never a document (GY-1124). A pass compares the versions
 * with the view the previous pass kept and reads again only the rows that moved; `settled` is the
 * work index's own flag, kept current beside every write by the same trigger, and matches the
 * locked read's (GY-1027), which serves a settled delivery as its summary instead of its document.
 */
export const reconcileRowsSql = `SELECT w.id, w.number, w.xmin::text AS version, COALESCE(i.settled AND i.summary IS NOT NULL, false) AS settled
  FROM work_items w LEFT JOIN work_index i ON i.id = w.id ORDER BY w.number`;
/** Items a pass reads whole after its opening stand-ins (GY-727, GY-1027, GY-1124): the rows that moved since the view the pass keeps. */
export const reconcileRereadSql = 'SELECT w.id, w.number, w.xmin::text AS version, w.document FROM work_items w WHERE w.id = ANY($1::uuid[])';
/**
 * The versions of every row not settled now (plus any explicit `done` candidates in `$1`), never
 * their documents: `xmin` changes with every write to the row, including writes that bump no
 * revision (a claim renewal), so a pass that compares these with what it read knows which
 * unsettled or tracked items moved since (rows deleted or newly settled are caught by the write's
 * own row-version check or the next pass's opening). A settled delivery that stays settled is
 * never visited, so a batch's check grows with the live items, not with the history (GY-727).
 */
export const reconcileVersionsSql = `SELECT w.id, w.xmin::text AS version FROM work_items w
  JOIN (SELECT unnest($1::uuid[]) AS id UNION SELECT i.id FROM work_index i WHERE NOT i.settled) live ON live.id = w.id`;
/**
 * The row lock of an item a reconciliation batch writes (GY-1290), with the version of the row it
 * locked. Taken only once the batch holds the coordination lock, so the only writer it can wait
 * on is a lease renewal, which holds its item's lock alone for the length of its own write and
 * never waits on the coordination lock. It is the lock the batch's own UPDATE takes (`NO KEY
 * UPDATE`), never `FOR UPDATE`: a job wake inserting a job row checks its foreign key with `FOR
 * KEY SHARE` on the item after locking job rows, and the batch takes job rows at its commit, so a
 * `FOR UPDATE` here deadlocked against that check.
 */
export const reconcileRowLockSql = 'SELECT xmin::text AS version FROM work_items WHERE id = $1 FOR NO KEY UPDATE';
/**
 * Whether a session holding the coordination lock (`$1`, a single-key advisory lock) waits on this
 * session (GY-1115), read with the session's `deadlock_timeout` in milliseconds (GY-1212). A
 * reconciliation batch asks before it queues for that lock to write; since GY-1290 it holds no row
 * lock then, so the answer is no unless that ever changes.
 */
export const reconcileCommitBlockingSql = `SELECT EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'advisory' AND l.granted
  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND l.classid = ($1::bigint >> 32)::oid AND l.objid = ($1::bigint & 4294967295)::oid AND l.objsubid = 1
  AND pg_backend_pid() = ANY(pg_blocking_pids(l.pid))) AS blocking,
  round(EXTRACT(EPOCH FROM current_setting('deadlock_timeout')::interval) * 1000)::int AS deadlock_ms`;
/**
 * The `lock_timeout` a batch's wait for the coordination lock uses (GY-1212): `wantedMs`, at most
 * half of `deadlockMs`, so the wait always gives up before a deadlock check would fire.
 */
export function commitLockWaitMs(wantedMs: number, deadlockMs: number) {
  const wanted = Math.max(1, Math.floor(wantedMs));
  return Number.isFinite(deadlockMs) && deadlockMs > 0 ? Math.max(1, Math.min(wanted, Math.floor(deadlockMs / 2))) : wanted;
}
