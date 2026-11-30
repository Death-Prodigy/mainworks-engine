/**
 * JSON with recursively sorted object keys and `undefined` members dropped (as JSON.stringify
 * drops them), for deciding whether a record changed. Postgres jsonb returns keys in its own
 * order, so a record rebuilt with the same content in another key order compared unequal under
 * plain JSON.stringify: on 2026-09-25 the reconcile tick re-saved unchanged merge-queue entries
 * every few seconds (revision +1 each), which discarded every GitHub observation taken meanwhile
 * and deadlocked the merge queue.
 */
const simpleKey = /^[A-Za-z0-9_$-]+$/;
export function stableJson(value: unknown): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') return Number.isFinite(value as number) ? String(value) : 'null';
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type !== 'object') return 'null';
  if (Array.isArray(value)) {
    let out = '[';
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out += ',';
      const entry = value[i];
      out += entry === undefined ? 'null' : stableJson(entry);
    }
    return out + ']';
  }
  if (value instanceof Date) return JSON.stringify(value);
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > 1) {
    let sorted = true;
    for (let i = 1; i < keys.length; i++) if (keys[i - 1] > keys[i]) { sorted = false; break; }
    if (!sorted) keys.sort();
  }
  let out = '{', first = true;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i], entry = record[key];
    if (entry === undefined || typeof entry === 'function') continue;
    if (!first) out += ',';
    first = false;
    out += (simpleKey.test(key) ? `"${key}"` : JSON.stringify(key)) + ':' + stableJson(entry);
  }
  return out + '}';
}

/**
 * Whether `value` now differs, as `stableJson` would judge it, from `before` — its plain
 * `JSON.stringify` taken earlier. Equal text is unchanged; otherwise the two are compared parsed,
 * with keys in any order, stopping at the first difference. The reconciliation pass judges every
 * open item this way under the coordination lock, where two `stableJson` calls (sorting every key
 * of a ~45 KB document) were a fifth of its hold (GY-1027).
 */
export function jsonChanged(before: string, value: unknown) {
  const after = JSON.stringify(value);
  if (after === before) return false;
  if (after.length !== before.length) return true;
  return !jsonEqual(JSON.parse(before), JSON.parse(after));
}
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((entry, index) => jsonEqual(entry, (b as unknown[])[index]));
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>, keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]));
}
