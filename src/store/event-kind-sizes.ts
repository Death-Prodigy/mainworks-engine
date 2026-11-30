import type pg from 'pg';
import { formatAge } from '../model/duration.js';
import { compactionStatementTimeoutMs } from './compaction.js';

/** GY-4408: at most hourly, record the five largest event kinds by bytes, rows and oldest row age. */
export const largestEventKindsIntervalMs = 60 * 60_000;

export interface LargestEventKind {
  kind: string;
  bytes: number;
  rows: number;
  oldestAt: string;
}

export interface LargestEventKindsReport {
  at: string;
  sampled: boolean;
  kinds: LargestEventKind[];
}

const exactSql = `SELECT kind, count(*)::bigint AS rows, COALESCE(sum(pg_column_size(payload)), 0)::bigint AS bytes, min(created_at) AS oldest
  FROM events GROUP BY kind ORDER BY bytes DESC, rows DESC, kind ASC LIMIT 5`;

const sampledSql = (percent: number) => `WITH sampled AS (
    SELECT kind, count(*)::bigint AS sampled_rows, COALESCE(sum(pg_column_size(payload)), 0)::bigint AS sampled_bytes
    FROM events TABLESAMPLE SYSTEM(${percent})
    GROUP BY kind ORDER BY sampled_bytes DESC, sampled_rows DESC, kind ASC LIMIT 5
  )
  SELECT s.kind,
    round(s.sampled_rows * (100.0 / ${percent}))::bigint AS rows,
    round(s.sampled_bytes * (100.0 / ${percent}))::bigint AS bytes,
    (SELECT min(e.created_at) FROM events e WHERE e.kind = s.kind) AS oldest
  FROM sampled s
  ORDER BY bytes DESC, rows DESC, kind ASC`;

const samplePercents = [1, 0.2] as const;

let lastReport: LargestEventKindsReport | null = null;
export const lastLargestEventKinds = () => lastReport;

const formatBytes = (bytes: number) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB`
    : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB`
      : bytes >= 1e3 ? `${(bytes / 1e3).toFixed(1)} KB`
        : `${bytes} B`;

export function largestEventKindsLine(report: LargestEventKindsReport | null, now = Date.now()): string {
  if (!report) return 'Largest event kinds have not been measured since the server started';
  const ago = `${Math.max(0, Math.floor((now - Date.parse(report.at)) / 60_000))} min ago`;
  const suffix = report.sampled ? ', sampled' : '';
  if (!report.kinds.length) return `Largest event kinds (${ago}${suffix}): none`;
  const items = report.kinds.map(k =>
    `${k.kind} ${formatBytes(k.bytes)} (${k.rows} ${k.rows === 1 ? 'row' : 'rows'}, oldest ${formatAge(k.oldestAt, now)})`,
  );
  return `Largest event kinds (${ago}${suffix}): ${items.join(', ')}`;
}

async function runBoundedRead(pool: pg.Pool, sql: string, timeoutMs: number): Promise<LargestEventKind[]> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN READ ONLY');
    await db.query(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
    const result = await db.query(sql);
    await db.query('COMMIT');
    return result.rows.map(row => ({
      kind: String(row.kind),
      bytes: Number(row.bytes),
      rows: Number(row.rows),
      oldestAt: new Date(row.oldest).toISOString(),
    }));
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

/**
 * Measure the five largest event kinds by payload bytes within GY-4284's 4.5 s statement bound,
 * falling back to block-level TABLESAMPLE SYSTEM if the exact aggregate times out.
 */
export async function measureLargestEventKinds(
  pool: pg.Pool,
  options: { statementTimeoutMs?: number; now?: number } = {},
): Promise<LargestEventKindsReport> {
  const timeoutMs = Math.max(1, Math.floor(options.statementTimeoutMs ?? compactionStatementTimeoutMs));
  const at = new Date(options.now ?? Date.now()).toISOString();
  try {
    const kinds = await runBoundedRead(pool, exactSql, timeoutMs);
    lastReport = { at, sampled: false, kinds };
    return lastReport;
  } catch (error) {
    if ((error as { code?: string }).code !== '57014') throw error;
  }
  for (let i = 0; i < samplePercents.length; i++) {
    try {
      const kinds = await runBoundedRead(pool, sampledSql(samplePercents[i]), timeoutMs);
      lastReport = { at, sampled: true, kinds };
      return lastReport;
    } catch (error) {
      if ((error as { code?: string }).code !== '57014' || i === samplePercents.length - 1) throw error;
    }
  }
  throw new Error('Unreachable');
}
