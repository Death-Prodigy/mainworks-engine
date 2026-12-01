



/**
 * Why create or requirements refuses an item's criteria, or null: every item, of every type, must
 * carry at least one criterion with an `e2e:` proof — a new case or an existing one, which the
 * merge writer's trial runs against the served head. There is no chore exemption and no opt-out
 * sentence: a description never changes the rule.
 */
export function e2eProofRefusal(input: { type: string; description?: string | null; criteria: readonly { proofs: readonly string[] }[] }): string | null {
  if (input.criteria.some(criterion => criterion.proofs.some(proof => proof.startsWith('e2e:')))) return null;
  return `a ${input.type} item owes an end-to-end proof: give a criterion an e2e:NAME proof bound to its case e2e/cases/NAME.json — a new case or an existing one`;
}

/** The sentences the filing validation words, so a reader can tell one from any other refusal. */
const filingRefusals = (['feature', 'bug', 'chore'] as const)
  .map(type => e2eProofRefusal({ type, description: null, criteria: [] }))
  .concat([e2eServeRefusal({ criteria: [{ proofs: ['e2e:name'] }], serve: false, previewable: false })])
  .filter((refusal): refusal is string => refusal !== null);
/** Whether a refusal is the filing validation's, so the attention that carries it names its one answer. */
export const isFilingRefusal = (refusal: string): boolean => filingRefusals.includes(refusal);

/**
 * Why create refuses an item whose criteria carry `e2e:` proofs in a repository with no way to
 * serve a head for them, or null: the repository's policy must declare `e2e.serve { command, url,
 * readySeconds }`, or a previewable application (`delivery.applications`), which the trial serves
 * the way a preview does.
 */
export function e2eServeRefusal(input: { criteria: readonly { proofs: readonly string[] }[]; serve: boolean; previewable: boolean }): string | null {
  const proofs = [...new Set(input.criteria.flatMap(criterion => criterion.proofs.filter(proof => proof.startsWith('e2e:'))))];
  if (!proofs.length || input.serve || input.previewable) return null;
  return `${proofs[0]} has no way to serve a head: declare "e2e": { "serve": { "command", "url", "readySeconds" } } in graphyard.json, or declare a previewable application in delivery.applications`;
}

const unboundedFileGroup = /\b(?:the|all|every|each)\s+(?:[a-z0-9_-]+\s+){0,5}(?:test\s+)?(?:files?|tests?|specs?|modules?|callers?|routes?|handlers?|scripts?)\b/i;
const unboundedThroughClause = /\b(?:only\s+through|through\s+(?:one|a)\s+shared\s+helper)\b/i;
const boundedFileSubject = /\b(?:at\s+least\s+\d+|both|\d+\s+(?:[a-z0-9_-]+\s+){0,3}(?:test\s+)?(?:files?|tests?|specs?|modules?|callers?|routes?|handlers?|scripts?))\b|\*|\b(?:src|tests|web|scripts|e2e|browser-tests)\/[\w./-]+\.(?:ts|tsx|js|mjs|json)\b/i;

/**
 * GY-4478: why create or requirements refuses a criterion with an unbounded file-set scope
 * (for example "The merge-writer cycle test files build ... only through one shared helper"),
 * or null. Returns one line saying how to bound the set.
 */
export function unboundedScopeRefusal(criteria: readonly { id: string; text: string }[]): string | null {
  for (const criterion of criteria) {
    for (const clause of criterion.text.split(/[;\n]+|(?<=[.!?])\s+/)) {
      const through = unboundedThroughClause.exec(clause);
      if (!through) continue;
      const subject = clause.slice(0, through.index);
      if (!unboundedFileGroup.test(subject) || boundedFileSubject.test(subject)) continue;
      return `${criterion.id} has unbounded scope: bound the file set with explicit file paths, a glob, or a count (for example, "At least 10 … files, named in the commit message")`;
    }
  }
  return null;
}
