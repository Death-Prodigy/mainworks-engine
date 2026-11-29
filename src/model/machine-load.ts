// Concern: GY-3528 — the heavy-job budget and each machine's load in the words the Workers page and master status show.

/** The short name a host target shows: `gy-compute@vish-msi:2222` is vish-msi. */
export const machineName = (name: string) => name.replace(/^.*@/, '').replace(/:\d+$/, '');
/** Deduplicate and sort factory names from one or more lists or single values. */
export const mergeFactories = (...sources: readonly (string | readonly string[] | undefined)[]): string[] => {
  const seen = new Set<string>();
  for (const source of sources) {
    const items = typeof source === 'string' ? [source] : Array.isArray(source) ? source : [];
    for (const item of items) {
      if (typeof item !== 'string') continue;
      const clean = item.trim().slice(0, 120);
      if (clean) seen.add(clean);
    }
  }
  return [...seen].sort().slice(0, 50);
};
/** Remove a `mainworks host add …` instruction from a listed machine's status text. */
export const stripHostAdd = (text: string): string =>
  text
    .replace(/\s*(?:[:;]\s*|\s*or\s+)?\brun\s+mainworks\s+host\s+add\b[^.;\n]*/gi, '')
    .replace(/\s*\(\s*\)\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/[:;,\s]+$/, '')
    .trim();
/** The budget in one line: `13 heavy-job slots (this machine 4, vish-msi 4, omarchypc 5)`. */
export const budgetLine = (machines: readonly { name: string; local?: boolean; slots: number }[]) =>
  `${machines.reduce((sum, machine) => sum + machine.slots, 0)} heavy-job slots (${machines.map(machine => `${machine.local ? 'this machine' : machineName(machine.name)} ${machine.slots}`).join(', ')})`;
/** One machine's load in one line: `vish-msi: 3 of 24 cores busy, 2 shards, 58°C/85°C` (shards for a compute host, GY-3706; limit GY-4255), or away. */
export const machineLine = (machine: { name: string; local?: boolean; away: boolean; cores: number | null; busy?: number | null; celsius: number | null; limit?: number | null; shards?: number; factories?: readonly string[] }) =>
  `${machine.local ? 'this machine' : machineName(machine.name)}: ${machine.away && !machine.local ? 'away'
    : `${machine.busy == null ? '—' : Math.round(machine.busy)} of ${machine.cores ?? '—'} cores busy${machine.shards === undefined ? '' : `, ${machine.shards} shard${machine.shards === 1 ? '' : 's'}`}${machine.celsius === null ? (machine.limit == null ? '' : `, limit ${Math.round(machine.limit)}°C`) : `, ${Math.round(machine.celsius)}°C${machine.limit == null ? '' : `/${Math.round(machine.limit)}°C`}`}`}${machine.factories?.length ? ` · used by ${machine.factories.join(', ')}` : ''}`;
/** GY-3704: a host's last check fallback, shown beside its load: `last check fell back to this machine at 2026-11-22T07:00:00Z: host … dropped a shard: …`. */
export const fallbackLine = (fallback: { reason: string; at: string }) => `last check fell back to this machine at ${fallback.at}: ${fallback.reason}`;
