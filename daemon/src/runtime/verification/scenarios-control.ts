import { waitForRuntimeVerificationMessages } from './message-observer'
import { acceptedPrompt, type ScenarioOptions, waitForCompletedToken } from './scenario-support'

interface InterruptProbe {
  readonly command: string
  waitStarted(timeoutMs: number): Promise<number>
  captureTree(): number[]
  waitStopped(pids: readonly number[], timeoutMs: number): Promise<boolean>
}

export async function runInterruptScenario(
  options: ScenarioOptions & { readonly probe: InterruptProbe },
): Promise<{
  readonly probeRootPid: number
  readonly probePids: readonly number[]
  readonly interruptedResult: true
  readonly workerContinued: true
}> {
  await acceptedPrompt(
    options,
    {
      text: `Execute this verification command exactly and do not finish before it completes: ${options.probe.command}`,
    },
    'interrupt probe prompt',
  )
  const probeRootPid = await options.probe.waitStarted(options.timeoutMs)
  const probePids = options.probe.captureTree()
  await options.session.handle.interrupt()
  await waitForRuntimeVerificationMessages({
    read: options.session.readMessages,
    accept: (snapshot) =>
      snapshot.interruptedResultSeqs.length > 0 && snapshot.turnEnded.length > 0,
    timeoutMs: options.timeoutMs,
    description: 'interrupted terminal and durable turn end',
  })
  if (!(await options.probe.waitStopped(probePids, options.timeoutMs))) {
    throw new Error(`verification probe subtree remained after interrupt: ${probePids.join(',')}`)
  }

  const recoveryToken = `RECOVER_${options.nonce}`
  await acceptedPrompt(
    options,
    { text: `Reply with exactly ${recoveryToken}.` },
    'post-interrupt prompt',
  )
  await waitForCompletedToken(options, recoveryToken, 2)
  return { probeRootPid, probePids, interruptedResult: true, workerContinued: true }
}
