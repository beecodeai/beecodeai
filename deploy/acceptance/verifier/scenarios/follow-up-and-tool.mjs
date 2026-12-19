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

export function workfileReference(content) {
  // 模型可能在同一评论里把同一个 canonical 引用写两次（内联 + 单独一行），
  // 仍是交付了一个 Workfile 引用；按唯一引用计数，不同引用仍判失败。
  const references = new Set(content.match(/mention:\/\/workfile\/\d+\/\d+\.[a-z0-9]+/giu) ?? [])
  if (references.size !== 1) throw new Error('Agent did not publish one canonical Workfile reference')
  return [...references][0]
}

export async function run(context, prompts) {
  const state = await createCaseTask(context)
  await postPrompt(context, state, prompts.followUpFirst)
  await waitForSession(context, state)
  const observer = await openSessionObserver(context, state.sessionId)
  try {
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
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
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'second follow-up turn', {
      fromIndex: frameIndex,
    })
    const reference = workfileReference(comment.content)
    const contents = await context.client.readWorkfile(reference)
    if (!contents.includes(String(context.second))) throw new Error('Workfile contents do not match')
    await assertIdentityUnchanged(context, state, baseline)
    return { taskId: state.taskId, sessionId: state.sessionId, reference, contents }
  } finally {
    observer.close()
  }
}
