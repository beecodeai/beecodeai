/** Resolve role fields for snapshots created before durable Task roles existed. */
export function resolveTaskAgentRoles(
  agentIds: string[],
  pausedAgentIds: string[],
  executorAgentId: string | null | undefined,
  reviewerAgentId: string | null | undefined,
): { executorAgentId: string | null; reviewerAgentId: string | null } {
  const legacyFirst = agentIds[0] ?? pausedAgentIds[0] ?? null
  const legacySecond = agentIds[1] ?? pausedAgentIds[0] ?? legacyFirst
  return {
    executorAgentId: executorAgentId ?? legacyFirst,
    reviewerAgentId: reviewerAgentId ?? legacySecond,
  }
}
