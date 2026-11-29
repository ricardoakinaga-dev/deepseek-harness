/** Submit the fixture's human acceptance after the first round reports progress. */
export const name = 'goal-round-acceptance'
export const inject = ['commands', 'goals']

/** @param {import('@deepseek-ai/cordis').Context} ctx - Composed runtime services. */
export function apply(ctx) {
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    if (turn !== 2 || agent.session.header.parentSession !== undefined) return
    const goal = ctx.goals.get(agent)
    const progress = agent.session.deriveMessages().findLast(message => message.role === 'assistant')
    if (goal?.roundsStarted !== 1 || progress?.content.length !== 1
      || progress.content[0]?.type !== 'text' || progress.content[0].text !== 'SDK_GOAL_PROGRESS') {
      throw new Error('goal acceptance requires the first round to report SDK_GOAL_PROGRESS')
    }
    const acceptance = await ctx.commands.execute(agent, '/goal accept first-round', [], signal)
    if (acceptance?.result.kind !== 'success') throw new Error('goal round acceptance command failed')
  })
}
