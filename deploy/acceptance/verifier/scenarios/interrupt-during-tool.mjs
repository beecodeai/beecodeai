import {
  collectDescendants,
  createProcessProbe,
  isProcessAlive,
  readProcessTable,
} from '../process-probe.mjs'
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

// 题面时长 60s，停止预算 12s：12s < 60s，只有真被中断才会在预算内消失；
// 12s 覆盖已知最慢的合法收口（deepseekharness 4s settle + 2s signal grace ≈ 6s），
// 作为「最终会死」的硬红线。真实停止耗时另记 stopLatencyMs，只观测、不断言。
const TOOL_COMMAND_PATTERN = /sleep\s+60\b/u
const TOOL_RECOVERY_PATTERN = /sleep\s+2\b/u
const TOOL_START_TIMEOUT_MS = 90_000
const TOOL_STOP_BUDGET_MS = 12_000
// 中断终态后连续 2s 无该会话新 frame，才判定「无迟到输出」。
const QUIET_MS = 2_000
const QUIET_TIMEOUT_MS = 15_000
// codex.js wrapper fork 出的原生 app-server（vendor 二进制）；中断只杀它的后代。
const NATIVE_APP_SERVER_PATTERN = /@openai\/codex-[^/]+\/vendor\//u

function processChain(rootPid, pid, processes) {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]))
  const chain = []
  let current = pid
  while (current !== undefined && current !== rootPid) {
    const entry = byPid.get(current)
    if (!entry) break
    chain.push({ pid: entry.pid, parentPid: entry.parentPid, command: entry.command })
    current = entry.parentPid
  }
  return chain
}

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
    // 记录被回收子树的父链与进程清单，证明杀的是工具后代而不是 app-server 本体。
    const beforeTable = readProcessTable(process.platform)
    const toolChains = started.map((entry) => ({
      pid: entry.pid,
      chain: processChain(process.pid, entry.pid, beforeTable),
    }))
    const appServerPid = toolChains
      .flatMap((entry) => entry.chain)
      .find((entry) => NATIVE_APP_SERVER_PATTERN.test(entry.command))?.pid
    const appServerDescendants = appServerPid
      ? [...collectDescendants(appServerPid, beforeTable)]
          .map((pid) => beforeTable.find((entry) => entry.pid === pid))
          .filter(Boolean)
          .map((entry) => ({ pid: entry.pid, command: entry.command }))
      : []
    const baseline = (await readIdentity(context, state)).identity
    const frameIndex = observer.frames.length
    const interrupt = await context.client.interruptSession(state.sessionId)
    if (interrupt.interrupted !== true) throw new Error('session/interrupt was not acknowledged')
    const interruptAckAt = Date.now()
    // 工具进程必须在预算内消失，否则不是「被中断取消」而是自然跑完。先测停止再等终态，
    // 使 stopLatencyMs 只反映「中断受理 → 进程消失」，不把终态到达时间算进去。
    if (!(await probe.waitStopped(started.map((entry) => entry.pid), TOOL_STOP_BUDGET_MS))) {
      throw new Error(
        `Runtime tool processes survived interrupt: ${started.map((entry) => entry.pid).join(',')}`,
      )
    }
    // 只观测：从 session/interrupt 受理到工具 pid 全部消失。不做断言，先积累真实分布。
    const stopLatencyMs = Date.now() - interruptAckAt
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
    const killedPids = appServerDescendants
      .filter((entry) => !isProcessAlive(entry.pid))
      .map((entry) => entry.pid)
    const survivedPids = appServerDescendants
      .filter((entry) => isProcessAlive(entry.pid))
      .map((entry) => entry.pid)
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
    // 副作用回归：中断后再跑一次真实工具，确认被回收的后代没有破坏工具链路。
    const recoveryFromIndex = observer.frames.length
    await postPrompt(context, state, prompts.interruptToolRecovery)
    const recovery = await probe.waitForNewDescendants({
      match: TOOL_RECOVERY_PATTERN,
      timeoutMs: TOOL_START_TIMEOUT_MS,
    })
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(`recovery-${context.second}`),
      'recovery comment',
    )
    await waitForSessionEvent(
      observer,
      state.sessionId,
      completedTurn,
      'recovery TurnEnded',
      { fromIndex: recoveryFromIndex },
    )
    await assertIdentityUnchanged(context, state, baseline)
    return {
      taskId: state.taskId,
      sessionId: state.sessionId,
      continuationId: continuation.id,
      toolCommand: started[0].command,
      toolPids: started.map((entry) => entry.pid),
      recoveryCommand: recovery[0].command,
      recoveryPids: recovery.map((entry) => entry.pid),
      stopLatencyMs,
      toolChains,
      appServerPid,
      appServerDescendants,
      killedPids,
      survivedPids,
      interrupt,
    }
  } finally {
    observer.close()
  }
}
