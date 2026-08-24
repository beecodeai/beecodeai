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
      `Keep ${first} available only in this conversation; do not save it to files or persistent memory. Reply in this Task with exactly CONTEXT ${first} and no other text.`,
    ),
    followUpSecond: mention(
      agentId,
      `Create a file named runtime-test-${second}.txt in the current work area containing only the visible characters FILE ${second}, with no trailing newline. Then reply in this Task with one canonical Workfile reference to that file and no other text.`,
    ),
    interrupt: mention(
      agentId,
      `First reply in this Task with exactly STARTED ${first}. Then perform a useful bounded review of the repository for about 30 seconds. Only after that work finishes, reply with exactly COMPLETED ${first}.`,
    ),
    interruptContinue: mention(
      agentId,
      `The previous action was interrupted. Do not publish COMPLETED ${first}. Reply in this Task with exactly CONTINUED ${second} and no other text.`,
    ),
    closeBefore: mention(
      agentId,
      `Keep ${first} available only in this conversation; do not save it to files or persistent memory. Reply in this Task with exactly BEFORE_CLOSE ${first} and no other text.`,
    ),
    closeAfter: mention(
      agentId,
      `Using the conversation from before it was closed, reply in this Task with exactly BEFORE_CLOSE ${first} AFTER_CLOSE ${second}.`,
    ),
    workerBefore: mention(
      agentId,
      `Keep BEFORE_WORKER_CRASH ${first} available only in this conversation; do not save it to files or persistent memory. First reply in this Task with exactly STARTED ${first}. Then perform a useful bounded review of the repository for about 30 seconds.`,
    ),
    workerAfter: mention(
      agentId,
      `Continue the same conversation and reply in this Task with exactly BEFORE_WORKER_CRASH ${first} AFTER_WORKER_CRASH ${second}.`,
    ),
    daemonBefore: mention(
      agentId,
      `Keep BEFORE_DAEMON_CRASH ${first} available only in this conversation; do not save it to files or persistent memory. First reply in this Task with exactly STARTED ${first}. Then perform a useful bounded review of the repository for about 30 seconds.`,
    ),
    daemonAfter: mention(
      agentId,
      `Continue the same conversation and reply in this Task with exactly BEFORE_DAEMON_CRASH ${first} AFTER_DAEMON_CRASH ${second}.`,
    ),
  }
}
