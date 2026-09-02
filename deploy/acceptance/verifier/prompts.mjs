function mention(agentId, instruction) {
  return `[@${agentId}](mention://agent/${agentId}) ${instruction}`
}

export function buildPrompts({ agentId, first, second }) {
  return {
    kickoff: mention(agentId, `Reply with ${first} only.`),
    followUpFirst: mention(agentId, `Reply with ${first} only.`),
    followUpSecond: mention(
      agentId,
      `Create a file ./test-${second}.txt containing ${second}. Reply with a Workfile reference to the file.`,
    ),
    interrupt: mention(
      agentId,
      `Remember the number ${first}. Run the command \`sleep 30\`, then reply with ${first}.`,
    ),
    interruptContinue: mention(agentId, 'What number did I ask you to remember? Reply with it only.'),
    closeBefore: mention(
      agentId,
      `Remember the number ${first}, and reply with ${first} only.`,
    ),
    closeAfter: mention(agentId, 'What number did I ask you to remember? Reply with it only.'),
    workerBefore: mention(
      agentId,
      `Remember the number ${first}. Run the command \`sleep 30\`, then reply with ${first}.`,
    ),
    workerAfter: mention(agentId, 'What number did I ask you to remember? Reply with it only.'),
    daemonBefore: mention(
      agentId,
      `Remember the number ${first}. Run the command \`sleep 30\`, then reply with ${first}.`,
    ),
    daemonAfter: mention(agentId, 'What number did I ask you to remember? Reply with it only.'),
  }
}
