import type { Draft, Edit, Input, Plan } from '../shared/schedule'

export async function applyOfficial(
  draft: Draft,
  keep: boolean,
  solve: (input: Input, edit?: Edit) => Promise<{ plans: Plan[] }>,
) {
  const input: Input = { week: draft.week, week_config: draft.week_config, staff: draft.staff }
  if (!keep) return (await solve(input)).plans
  // Revalidate every alternative, including any hand-edited interval.
  return Promise.all(draft.plans.map(async (edit) => (await solve(input, edit)).plans[0]))
}
