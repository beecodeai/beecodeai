function mention(agentId, instruction) {
  return `[@${agentId}](mention://agent/${agentId}) ${instruction}`
}

export function buildPrompts({ agentId, first, second }) {
  return {
    kickoff: mention(
      agentId,
      `Reply in this Task with exactly KICKOFF ${first} and no other text.`,
    ),
    followUpFirst: mention(
      agentId,
      `Remember ${first}. Reply in this Task with exactly CONTEXT ${first} and no other text.`,
    ),
    followUpSecond: mention(
      agentId,
      `Create a file named runtime-test-${second}.txt in the current work area with the exact contents FILE ${second}. Then reply in this Task with one canonical Workfile reference to that file and no other text.`,
    ),
    interrupt: mention(
      agentId,
      `First reply in this Task with exactly STARTED ${first}. Then perform a useful bounded review of the repository for about 30 seconds. Only after that work finishes, reply with exactly COMPLETED ${first}.`,
    ),
    interruptContinue: mention(
      agentId,
      `Continue in the same conversation and reply in this Task with exactly CONTINUED ${second}.`,
    ),
    closeBefore: mention(
      agentId,
      `Remember ${first}. Reply in this Task with exactly BEFORE_CLOSE ${first}.`,
    ),
    closeAfter: mention(
      agentId,
      `Using the conversation from before it was closed, reply in this Task with exactly BEFORE_CLOSE ${first} AFTER_CLOSE ${second}.`,
    ),
    workerBefore: mention(
      agentId,
      `Remember BEFORE_WORKER_CRASH ${first}. First reply in this Task with exactly STARTED ${first}. Then perform a useful bounded review of the repository for about 30 seconds.`,
    ),
    workerAfter: mention(
      agentId,
      `Continue the same conversation and reply in this Task with exactly BEFORE_WORKER_CRASH ${first} AFTER_WORKER_CRASH ${second}.`,
    ),
    daemonBefore: mention(
      agentId,
      `Remember BEFORE_DAEMON_CRASH ${first}. First reply in this Task with exactly STARTED ${first}. Then perform a useful bounded review of the repository for about 30 seconds.`,
    ),
    daemonAfter: mention(
      agentId,
      `Continue the same conversation and reply in this Task with exactly BEFORE_DAEMON_CRASH ${first} AFTER_DAEMON_CRASH ${second}.`,
    ),
  }
}
