import { waitForProductFact } from '../product-facts.mjs'
import {
  abortedResult,
  assertIdentityUnchanged,
  bashSleep30ToolUseId,
  completedTurn,
  createCaseTask,
  interruptedTurn,
  isAbortedToolResult,
  isUserPromptContaining,
  openSessionObserver,
  postPrompt,
  readIdentity,
  waitForAgentComment,
  waitForSession,
  waitForSessionEvent,
} from '../scenario-support.mjs'

export const name = 'interrupt-and-continue'

export async function run(context, prompts) {
  const state = await createCaseTask(context, name)
  await postPrompt(context, state, prompts.interrupt)
  await waitForSession(context, state)
  const observer = await openSessionObserver(context, state.sessionId)
  try {
    await waitForProductFact(
      async () =>
        (await context.client.sessionStatus(state.sessionId)).lastStatus === 'turn_running'
          ? true
          : undefined,
      { label: 'active turn before interrupt' },
    )
    let sleepToolUseId = null
    if (context.runtimeType === 'pi') {
      const toolUse = await waitForSessionEvent(
        observer,
        state.sessionId,
        (event) => bashSleep30ToolUseId(event) !== null,
        'Pi sleep tool use',
      )
      sleepToolUseId = bashSleep30ToolUseId(toolUse)
      if (!sleepToolUseId) throw new Error('Pi sleep tool use had no canonical id')
    }
    const baseline = (await readIdentity(context, state)).identity
    const interrupt = await context.client.interruptSession(state.sessionId)
    if (interrupt.interrupted !== true) throw new Error('session/interrupt was not acknowledged')
    if (sleepToolUseId) {
      await waitForSessionEvent(
        observer,
        state.sessionId,
        (event) => isAbortedToolResult(event, sleepToolUseId),
        'aborted Pi sleep tool result',
      )
    }
    await waitForSessionEvent(observer, state.sessionId, abortedResult, 'aborted Runtime result')
    await waitForSessionEvent(
      observer,
      state.sessionId,
      context.runtimeType === 'pi' ? interruptedTurn : completedTurn,
      'interrupted turn-ended',
    )

    const continueFromIndex = observer.frames.length
    const continuation = await postPrompt(context, state, prompts.interruptContinue)
    if (context.runtimeType === 'pi') {
      await waitForSessionEvent(
        observer,
        state.sessionId,
        (event) => isUserPromptContaining(event, prompts.interruptContinue),
        'Pi continuation prompt',
        { fromIndex: continueFromIndex },
      )
    }
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
      'continued comment',
    )
    await waitForSessionEvent(
      observer,
      state.sessionId,
      completedTurn,
      'continued turn-ended',
      { fromIndex: continueFromIndex },
    )
    if (context.runtimeType === 'pi') {
      const events = await context.client.taskEvents(state.taskId, continuation.id)
      const replies = events.items.filter(
        (event) =>
          event.type === 'comment' &&
          event.authorType === 'agent' &&
          event.authorId === context.agentId &&
          typeof event.content === 'string' &&
          event.content.includes(String(context.first)),
      )
      if (replies.length !== 1) {
        throw new Error(`Pi continuation produced ${replies.length} matching Agent comments`)
      }
    }
    await assertIdentityUnchanged(context, state, baseline)
    return { taskId: state.taskId, sessionId: state.sessionId, interrupt }
  } finally {
    observer.close()
  }
}
