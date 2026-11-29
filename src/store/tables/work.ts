import { defineTable } from '../tables.js';
import { eventWorkFunctions } from '../snapshot-delta.js';
import { eventsImmutableDdl } from '../compaction.js';
import { DELIVERY_EVENT_PREDICATE } from './production.js';

/** Work aggregates, their immutable history, and the durable integration jobs behind them. */
const workItems = defineTable({
  name: 'work_items', orderBy: 'number', serial: 'number',
  ddl: `CREATE TABLE IF NOT EXISTS work_items (
  id uuid PRIMARY KEY, number bigserial UNIQUE, document jsonb NOT NULL
);
-- GY-3013: retire compatibility fields once at startup, rather than on every read and write.
UPDATE work_items SET document = (document - ARRAY[
  'queue', 'queueSequence', 'queueEjection', 'queueHistory',
  'scopeRequest', 'carriedScopeRequest', 'scopeDecision', 'scopeWithdrawn', 'heldGroundings',
  'escalation', 'escalations', 'containmentQuarantine', 'parent', 'children', 'split', 'decomposition',
  'research', 'researchBrief', 'triage', 'pendingFollowUps', 'blockerProbe', 'documentation',
  'lane', 'speedTarget', 'mechanicalPlan', 'mechanicalAnswered'
]) || CASE WHEN document->>'blocker' LIKE 'Scope request refused%'
  THEN '{"blocker":null}'::jsonb ELSE '{}'::jsonb END
WHERE document ?| ARRAY[
  'queue', 'queueSequence', 'queueEjection', 'queueHistory',
  'scopeRequest', 'carriedScopeRequest', 'scopeDecision', 'scopeWithdrawn', 'heldGroundings',
  'escalation', 'escalations', 'containmentQuarantine', 'parent', 'children', 'split', 'decomposition',
  'research', 'researchBrief', 'triage', 'pendingFollowUps', 'blockerProbe', 'documentation',
  'lane', 'speedTarget', 'mechanicalPlan', 'mechanicalAnswered'
] OR document->>'blocker' LIKE 'Scope request refused%';`,
});
const events = defineTable({
  name: 'events', orderBy: 'seq', serial: 'seq',
  ddl: `CREATE TABLE IF NOT EXISTS events (
  seq bigserial PRIMARY KEY, work_id uuid REFERENCES work_items(id),
  actor text NOT NULL, kind text NOT NULL, payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), stage text
);
-- GY-3765: a whole-document row's stage, set as it is written, so the flow reads it without opening
-- the document. Existing rows of the flow's window are filled once; the ledger is otherwise append-only.
CREATE OR REPLACE FUNCTION graphyard_event_stage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.stage := NEW.payload->'work'->>'stage'; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS event_stage ON events;
CREATE TRIGGER event_stage BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION graphyard_event_stage();
DO $events$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'events'::regclass AND attname = 'stage' AND NOT attisdropped) THEN
    ALTER TABLE events ADD COLUMN stage text;
    DROP TRIGGER IF EXISTS immutable_events ON events;
    UPDATE events SET stage = payload->'work'->>'stage' WHERE payload ? 'work' AND created_at > now() - interval '8 days';
  END IF;
END $events$;
CREATE INDEX IF NOT EXISTS events_work ON events(work_id,seq);
-- The ledger's recent growth by kind (eventStats) is a range read on insertion time.
CREATE INDEX IF NOT EXISTS events_created ON events(created_at);
-- The intervention report reads a window of a few kinds (GY-422): by kind and time, never the
-- whole ledger newest-first.
CREATE INDEX IF NOT EXISTS events_kind_created ON events(kind,created_at);
-- An item's newest row carrying a whole document before a point in the ledger, in one probe: the
-- snapshot a save's delta extends, and the stage an item held before the intervention report's
-- window (GY-491).
CREATE INDEX IF NOT EXISTS events_work_whole ON events(work_id,seq) WHERE payload ? 'work';
-- The production watch restores its containment answers before the server listens, on every
-- restart (and every deploy restarts): newest record per item, and the newest pending set.
-- Partial on kind, so each read touches only its own records instead of the window's events.
CREATE INDEX IF NOT EXISTS events_deployment_contained ON events(work_id,seq DESC)
  WHERE kind='delivery.deployment-contained' AND work_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_deployment_pending ON events(created_at DESC,seq DESC)
  WHERE kind='production.deployment-pending';
CREATE INDEX IF NOT EXISTS events_work_revision ON events (work_id,(payload->'work'->>'revision'),seq)
  WHERE payload ? 'work';
-- Ledger compaction (store/compaction.ts, GY-3111): an item's first delivery event in one probe,
-- never a scan of the item's history.
CREATE INDEX IF NOT EXISTS events_work_delivery ON events(work_id,seq)
  WHERE ${DELIVERY_EVENT_PREDICATE};
-- GY-3402: the install-wide records (agent registry, connect requests, team access) are the newest
-- events of one kind family with no item. A LIKE on kind cannot use a btree under the database's
-- collation, so each read scanned the whole ledger; this answers them newest-first in one probe.
-- GY-3760: the events history page leaves the routine kinds (events-history.ts) out; on a ledger of
-- millions of heartbeats a filter on the primary key read millions of rows to fill one page. These
-- hold only the rows the page returns, newest first, for the whole ledger and for one item.
CREATE INDEX IF NOT EXISTS events_history ON events(seq) WHERE NOT (kind = ANY ('{github.observed,heartbeat}'::text[]));
CREATE INDEX IF NOT EXISTS events_work_history ON events(work_id,seq) WHERE NOT (kind = ANY ('{github.observed,heartbeat}'::text[]));
-- GY-3763: the flow numbers read the last 7 days' whole-document rows as a range on insertion time,
-- never testing a payload outside the window.
CREATE INDEX IF NOT EXISTS events_work_flow ON events(created_at) WHERE payload ? 'work' AND work_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_unowned_family ON events(split_part(kind,'.',1),seq) WHERE work_id IS NULL;
-- GY-3809: the stage backfill is done and gone, and so is its index.
DROP INDEX IF EXISTS events_stageless_delta;
${eventWorkFunctions}
-- Append-only but for the audited compaction of routine rows (store/compaction.ts, GY-979).
${eventsImmutableDdl}`,
});
/** Rows of one install-wide kind family (`prefix` ends in its '.'), through `events_unowned_family`. */
export const unownedFamilySql = (prefix: string, alias = 'events') =>
  `${alias}.work_id IS NULL AND split_part(${alias}.kind,'.',1) = '${prefix.slice(0, -1)}'`;
/** Where the next ledger compaction batch starts (store/compaction.ts): a lost row only restarts the pass. */
const ledgerCompactionCursor = defineTable({
  name: 'ledger_compaction_cursor', orderBy: 'id', cache: true,
  ddl: `CREATE TABLE IF NOT EXISTS ledger_compaction_cursor (id boolean PRIMARY KEY DEFAULT true CHECK (id), seq bigint NOT NULL);
ALTER TABLE ledger_compaction_cursor ADD COLUMN IF NOT EXISTS progress jsonb;`,
});
const receipts = defineTable({
  name: 'receipts', orderBy: 'actor,key',
  ddl: `CREATE TABLE IF NOT EXISTS receipts (
  actor text NOT NULL, key text NOT NULL, fingerprint text NOT NULL, result jsonb NOT NULL,
  PRIMARY KEY(actor,key)
);
-- Nullable so a restore of an older backup fills NULL; rows present when it is added read the migration's time.
ALTER TABLE receipts ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
CREATE INDEX IF NOT EXISTS receipts_created ON receipts(created_at);`,
});
const jobs = defineTable({
  name: 'jobs', orderBy: 'work_id',
  ddl: `CREATE TABLE IF NOT EXISTS jobs (
  work_id uuid PRIMARY KEY REFERENCES work_items(id), available_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz, token uuid, attempts int NOT NULL DEFAULT 0, error text
);
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS generation bigint NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS claimed_generation bigint NOT NULL DEFAULT 0;
-- Consecutive finishes that saved no observation (GY-506): the starvation count an attention
-- item is raised at, reset by the next observation that is saved.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS unobserved int NOT NULL DEFAULT 0;
-- Why an observation job was deferred rather than spent, recorded beside the deferral itself (GY-506).
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS deferred_reason text;
-- GY-806: when a prioritized wake made the job due (claimed ahead of polled jobs until its claim);
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS webhook_at timestamptz;
ALTER TABLE jobs DROP COLUMN IF EXISTS refreshed_until, DROP COLUMN IF EXISTS held_on,
  DROP COLUMN IF EXISTS refusals, DROP COLUMN IF EXISTS held_until, DROP COLUMN IF EXISTS held_reason;`,
});

export const workTables = [workItems, events, ledgerCompactionCursor, receipts, jobs];
