import { waitForRuntimeVerificationMessages } from './message-observer'
import {
  acceptedPrompt,
  type ScenarioOptions,
  waitForDeliveredInputCompletion,
} from './scenario-support'

interface InterruptProcessObserver {
  waitForNewDescendants(timeoutMs: number): Promise<number[]>
  waitStopped(pids: readonly number[], timeoutMs: number): Promise<boolean>
}

/**
 * 取消证明的停止预算：必须显著小于题面时长（sleep 60），否则工具自然跑完也会返回 true，
 * 无法区分「被中断杀掉」与「自己结束」。12s 覆盖已知最慢的合法收口（~6s）并留 2x 余量。
 * 见任务 44121。
 */
const INTERRUPT_STOP_BUDGET_MS = 12_000

export async function runInterruptScenario(
  options: ScenarioOptions & { readonly processObserver: InterruptProcessObserver },
): Promise<{
  readonly commandPids: readonly number[]
  readonly interruptedResult: true
  readonly workerContinued: true
}> {
  await acceptedPrompt(
    options,
    {
      text: 'Run the command `sleep 60` and wait for it to finish.',
    },
    'interrupt probe prompt',
  )
  const commandPids = await options.processObserver.waitForNewDescendants(options.timeoutMs)
  await options.session.handle.interrupt()
  await waitForRuntimeVerificationMessages({
    read: options.session.readMessages,
    accept: (snapshot) =>
      snapshot.interruptedResultSeqs.length > 0 && snapshot.turnEnded.length > 0,
    timeoutMs: options.timeoutMs,
    description: 'interrupted terminal and durable turn end',
  })
  if (!(await options.processObserver.waitStopped(commandPids, INTERRUPT_STOP_BUDGET_MS))) {
    throw new Error(`Runtime command processes remained after interrupt: ${commandPids.join(',')}`)
  }

  await acceptedPrompt(
    options,
    { text: 'Reply briefly to confirm this session can continue.' },
    'post-interrupt prompt',
  )
  await waitForDeliveredInputCompletion(options, 2)
  return { commandPids, interruptedResult: true, workerContinued: true }
}
