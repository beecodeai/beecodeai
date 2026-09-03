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
      text: 'Run the command `sleep 30` and wait for it to finish.',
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
  if (!(await options.processObserver.waitStopped(commandPids, options.timeoutMs))) {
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
