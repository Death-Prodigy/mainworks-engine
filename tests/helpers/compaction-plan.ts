import assert from 'node:assert/strict';

import type { PlanNode } from './query-plan.js';

/** Check actual index work, including filtered rows, rather than host scheduling latency. */
export function assertCompactionPlan(plan: PlanNode, batch: number): void {
  if (plan['Relation Name'] === 'events' && /Scan/.test(plan['Node Type'])) {
    assert.match(plan['Node Type'], /Index|Bitmap Heap Scan/, `unbounded events access: ${JSON.stringify(plan)}`);
    const touched = ((plan['Actual Rows'] ?? 0) + (plan['Rows Removed by Filter'] ?? 0)) * (plan['Actual Loops'] ?? 0);
    assert.ok(touched <= batch, `unbounded events rows: ${touched} > batch ${batch}: ${JSON.stringify(plan)}`);
  }
  for (const child of plan.Plans ?? []) assertCompactionPlan(child, batch);
}
