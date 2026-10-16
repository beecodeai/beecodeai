import { createProcessProbe } from '../process-probe.mjs'
import {
  abortedResult,
  assertIdentityUnchanged,
  assertNoLateTurnOutput,
  completedTurn,
  createCaseTask,
  interruptedTurn,
  openSessionObserver,
  postPrompt,
  readIdentity,
  waitForAgentComment,
  waitForSession,
  waitForSessionEvent,
  waitForSessionEventFrame,
  waitForSessionQuiet,
} from '../scenario-support.mjs'

export const name = 'interrupt-during-tool'

// 题面时长 60s，停止预算 25s：25s < 60s，只有真被中断才会在预算内消失。
const TOOL_COMMAND_PATTERN = /sleep\s+60\b/u
const TOOL_START_TIMEOUT_MS = 90_000
const TOOL_STOP_BUDGET_MS = 25_000
// 中断终态后连续 2s 无该会话新 frame，才判定「无迟到输出」。
const QUIET_MS = 2_000
const QUIET_TIMEOUT_MS = 15_000

export async function run(context, prompts) {
  const state = await createCaseTask(context)
  // 探针必须在投 prompt 之前构造（构造即取 baseline）。
  const probe = createProcessProbe({ rootPid: process.pid })
  await postPrompt(context, state, prompts.interruptTool)
  await waitForSession(context, state)
  const observer = await openSessionObserver(context, state.sessionId)
  try {
    // 确定性信号：工具子进程真的启动（新增后代 + 命令行匹配 sleep 60）。
    const started = await probe.waitForNewDescendants({
      match: TOOL_COMMAND_PATTERN,
      timeoutMs: TOOL_START_TIMEOUT_MS,
    })
    const baseline = (await readIdentity(context, state)).identity
    const frameIndex = observer.frames.length
    const interrupt = await context.client.interruptSession(state.sessionId)
    if (interrupt.interrupted !== true) throw new Error('session/interrupt was not acknowledged')
    await waitForSessionEvent(observer, state.sessionId, abortedResult, 'aborted Runtime result', {
      fromIndex: frameIndex,
    })
    const { index: interruptedIndex } = await waitForSessionEventFrame(
      observer,
      state.sessionId,
      interruptedTurn,
      'interrupted TurnEnded',
      { fromIndex: frameIndex },
    )
    // 工具进程必须在预算内消失，否则不是「被中断取消」而是自然跑完。
    if (!(await probe.waitStopped(started.map((entry) => entry.pid), TOOL_STOP_BUDGET_MS))) {
      throw new Error(
        `Runtime tool processes survived interrupt: ${started.map((entry) => entry.pid).join(',')}`,
      )
    }
    // 无迟到输出：终态之后连续静默一段，再断言界后没有该轮继续输出（工具收尾 flush 允许）。
    await waitForSessionQuiet(observer, state.sessionId, {
      quietMs: QUIET_MS,
      timeoutMs: QUIET_TIMEOUT_MS,
    })
    assertNoLateTurnOutput(observer, state.sessionId, interruptedIndex)

    const continueFromIndex = observer.frames.length
    const continuation = await postPrompt(context, state, prompts.interruptContinue)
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
      'continued TurnEnded',
      { fromIndex: continueFromIndex },
    )
    await assertIdentityUnchanged(context, state, baseline)
    return {
      taskId: state.taskId,
      sessionId: state.sessionId,
      continuationId: continuation.id,
      toolCommand: started[0].command,
      toolPids: started.map((entry) => entry.pid),
      interrupt,
    }
  } finally {
    observer.close()
  }
}
