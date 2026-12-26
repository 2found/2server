import { report } from '../../../shared/cli/output';
import { coded } from '../../../shared/domain/codes';
import { planId,shortPlanId,type PlanSubject } from '../domain/plan-id';

export interface Approval {server: string; resource: string; apply: boolean; given?: string; preview: string}
// A preview names the plan. An apply with `--if-plan` goes on only when what it
// is about to do has the same id; call this before the first effect.
export function planApproval({server, resource, apply, given, preview}: Approval) {
  return async (subject: Pick<PlanSubject, 'before' | 'after' | 'domains'>): Promise<void> => {
    const id = await planId({server, resource, ...subject});
    if (!apply) {
      report({planId: id});
      console.log(`Plan: ${id.slice(0, shortPlanId)}`);
    } else if (given !== undefined && !id.startsWith(given))
      throw coded('E_PLAN_CHANGED', `${resource}: this is not the reviewed plan ${given.slice(0, shortPlanId)}; nothing was changed`,
        {hint: `Run ${preview} again, review it, then pass its plan id`});
  };
}
