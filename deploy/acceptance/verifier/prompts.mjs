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
      `Remember the number ${first}. Run the command \`sleep 8\`, then reply with ${first}.`,
    ),
    interruptTool: mention(
      agentId,
      `Remember the number ${first}. Run the command \`sleep 60\` in one tool call and wait for it to finish; only after it finishes, reply with ${first}.`,
    ),
    interruptContinue: mention(agentId, 'What number did I ask you to remember? Reply with it only.'),
    interruptToolRecovery: mention(
      agentId,
      `Run the command \`sleep 2 && echo recovery-${second}\` and reply with its output only.`,
    ),
    closeBefore: mention(
      agentId,
      `Remember the number ${first}, and reply with ${first} only.`,
    ),
    closeAfter: mention(agentId, 'What number did I ask you to remember? Reply with it only.'),
    workerRemember: mention(
      agentId,
      `Remember the number ${first}, and reply with ${first} only.`,
    ),
    workerActive: mention(agentId, 'Run the command `sleep 8`.'),
    workerAfter: mention(agentId, 'What number did I ask you to remember? Reply with it only.'),
    daemonRemember: mention(
      agentId,
      `Remember the number ${first}, and reply with ${first} only.`,
    ),
    daemonActive: mention(agentId, 'Run the command `sleep 8`.'),
    daemonAfter: mention(agentId, 'What number did I ask you to remember? Reply with it only.'),
  }
}
