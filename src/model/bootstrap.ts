import type { Work } from './work.js';
import type { BootstrapMode } from './policy.js';
import { postDeployProof } from './post-merge-proofs.js';
import { evidenceBindsCandidate } from './carry.js';
import { evidenceProves } from './mechanical-proofs.js';
import { pathScopesOverlap } from './documentation-glob.js';
export { pathScopesOverlap } from './documentation-glob.js';

export interface BootstrapObligation extends BootstrapMode { key: string; workId: string; criterionId: string; proof: string }

/**
 * A deferred proof is discharged only by a delivered change that actually ran it: trusted
 * passing evidence bound to that change's merged candidate and policy. Nothing an operator
 * or worker asserts can retire an obligation. GY-895: a manual: proof is judged, never counted
 * from titles, so its trusted pass discharges whatever it executed.
 */
export function deliveredProof(work: Work, proof: string) {
  return work.stage === 'done' && !!work.candidate && work.evidence.some(evidence => evidence.proof === proof && evidence.trusted
    && evidenceProves(proof, evidence)
    && evidenceBindsCandidate(work, evidence) && evidence.policyRevision === work.policyRevision);
}

/** Every bootstrap deferral no delivered change has proven yet. Derived, never asserted. */
export function bootstrapObligations(all: Work[]): BootstrapObligation[] {
  const declared: BootstrapObligation[] = [];
  for (const item of all) {
    for (const ac of item.criteria) {
      if (!ac.bootstrap) continue;
      for (const proof of ac.proofs) declared.push({ key: item.key, workId: item.id, criterionId: ac.id, proof, ...ac.bootstrap });
    }
  }
  return declared.length ? declared.filter(obligation => !all.some(item => deliveredProof(item, obligation.proof))) : declared;
}

/**
 * Obligations another change deferred on the contract this item touches: the files its candidate
 * was observed to change, and the contract paths its own deferrals name. A criterion of this item
 * cannot defer an inherited proof a second time: its own bootstrap declaration is deliberately not
 * consulted for the proofs it requires, so the deferral can never be renewed by the change that
 * inherits it.
 */
export function inheritedObligations(work: Work, all: Work[]): BootstrapObligation[] {
  if (work.stage === 'done') return [];
  const touched = [...(work.observation?.files ?? []), ...work.criteria.flatMap(ac => ac.bootstrap?.contractPaths ?? [])];
  if (!touched.length) return [];
  const alreadyRequired = new Set(work.criteria.flatMap(ac => ac.bootstrap ? [] : ac.proofs));
  const inherited: BootstrapObligation[] = [];
  for (const obligation of bootstrapObligations(all)) {
    if (obligation.workId === work.id || alreadyRequired.has(obligation.proof)) continue;
    if (inherited.some(seen => seen.proof === obligation.proof)) continue;
    if (touched.some(path => obligation.contractPaths.some(contract => pathScopesOverlap(path, contract)))) inherited.push(obligation);
  }
  return inherited;
}

/**
 * Exactly the proofs the acceptance gate demands for the current candidate: every criterion's
 * proofs but a declared post-deploy one (GY-1660), observed after delivery, and every inherited obligation.
 */
export function requiredProofs(work: Work, all: Work[]): string[] {
  return [...new Set([...work.criteria.flatMap(ac => ac.bootstrap ? [] : ac.proofs.filter(proof => !postDeployProof(proof))), ...inheritedObligations(work, all).map(obligation => obligation.proof)])];
}
