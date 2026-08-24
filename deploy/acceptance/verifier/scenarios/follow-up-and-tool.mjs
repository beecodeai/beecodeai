import {
  assertIdentityUnchanged,
  completedTurn,
  createCaseTask,
  openSessionObserver,
  postPrompt,
  readIdentity,
  waitForAgentComment,
  waitForSession,
  waitForSessionEvent,
} from '../scenario-support.mjs'

export const name = 'follow-up-and-tool'

function workfileReference(content) {
  const references = content.match(/mention:\/\/workfile\/\d+\/\d+\.[a-z0-9]+/giu) ?? []
  if (references.length !== 1) throw new Error('Agent did not publish one canonical Workfile reference')
  return references[0]
}

export async function run(context, prompts) {
  const state = await createCaseTask(context, name)
  await postPrompt(context, state, prompts.followUpFirst)
  await waitForSession(context, state)
  const observer = await openSessionObserver(context, state.sessionId)
  try {
    await waitForAgentComment(
      context,
      state,
      (content) => content === `CONTEXT ${context.first}`,
      'context comment',
    )
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'first follow-up turn')
    const baseline = (await readIdentity(context, state)).identity
    const frameIndex = observer.frames.length

    await postPrompt(context, state, prompts.followUpSecond)
    const comment = await waitForAgentComment(
      context,
      state,
      (content) => content.includes('mention://workfile/'),
      'Workfile comment',
    )
    await observer.waitFor(
      (frame) =>
        observer.frames.indexOf(frame) >= frameIndex &&
        frame.type === 'session-event' &&
        frame.event?.sessionId === state.sessionId &&
        completedTurn(frame.event),
      { timeoutMs: 120_000 },
    )
    const reference = workfileReference(comment.content)
    const contents = await context.client.readWorkfile(reference)
    if (contents !== `FILE ${context.second}`) throw new Error('Workfile contents do not match')
    await assertIdentityUnchanged(context, state, baseline)
    return { taskId: state.taskId, sessionId: state.sessionId, reference, contents }
  } finally {
    observer.close()
  }
}
