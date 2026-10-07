import { createHash } from 'node:crypto'
import { RuntimeWorkerResumeInvalidError } from '../worker/worker-protocol'
import type {
  RuntimeVerificationCaseWorkspace,
  RuntimeVerificationHost,
  RuntimeVerificationSession,
} from './host'
import { waitForRuntimeVerificationMessages } from './message-observer'
import { acceptedPrompt, waitForCompletedToken } from './scenario-support'

interface ResumeScenarioResult {
  readonly valid: {
    readonly sessionId: number
    readonly runtimeSessionId: string
    readonly originalWorkerInstanceId: string
    readonly resumedWorkerInstanceId: string
    readonly remembered: true
  }
  readonly invalid: { readonly reason: 'not_found'; readonly residueClean: true }
  /** 有 Base URL 的考卷：恢复前后各观察到多少条网关请求记录。 */
  readonly gateway: {
    readonly applicable: boolean
    readonly beforeResume: number
    readonly afterResume: number
  }
  readonly cleanupSessions: readonly RuntimeVerificationSession[]
}

export class RuntimeVerificationResumeScenarioFailure extends Error {
  constructor(
    readonly cause: unknown,
    readonly cleanupSessions: readonly RuntimeVerificationSession[],
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'RuntimeVerificationResumeScenarioFailure'
  }
}

export async function runResumeScenario(options: {
  readonly host: Pick<
    RuntimeVerificationHost,
    | 'openSession'
    | 'restartSession'
    | 'openSessionAttempt'
    | 'localGatewayApplicable'
    | 'localGatewayAttached'
    | 'localGatewayRecordCount'
  >
  readonly workspace: RuntimeVerificationCaseWorkspace
  readonly num: number
  readonly timeoutMs: number
}): Promise<ResumeScenarioResult> {
  let first: RuntimeVerificationSession | undefined
  let resumed: RuntimeVerificationSession | undefined
  let result: ResumeScenarioResult | undefined
  let scenarioError: unknown
  const waitForGatewayRecords = async (sessionId: number, minimum: number): Promise<number> => {
    const deadline = Date.now() + options.timeoutMs
    let count = options.host.localGatewayRecordCount(sessionId)
    while (count < minimum && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      count = options.host.localGatewayRecordCount(sessionId)
    }
    if (count < minimum) {
      throw new Error(`local gateway recorded ${count} requests, expected at least ${minimum}`)
    }
    return count
  }
  try {
    first = await options.host.openSession(options.workspace)
    const storedNumber = String(options.num)
    await acceptedPrompt(
      { session: first, num: options.num, timeoutMs: options.timeoutMs },
      {
        text: `Remember the number ${options.num}, and reply with ${options.num} only.`,
      },
      'resume setup prompt',
    )
    await waitForCompletedToken(
      { session: first, num: options.num, timeoutMs: options.timeoutMs },
      storedNumber,
      1,
    )
    if (
      options.host.localGatewayApplicable &&
      !options.host.localGatewayAttached(first.sessionId)
    ) {
      throw new Error('local gateway was not attached to the first session')
    }
    const gatewayBeforeResume = options.host.localGatewayApplicable
      ? await waitForGatewayRecords(first.sessionId, 1)
      : 0
    const runtimeSessionId = first.runtimeSessionId
    await first.forceKill()
    await waitForRuntimeVerificationMessages({
      read: first.readMessages,
      accept: (snapshot) =>
        snapshot.terminals.some(
          (terminal) =>
            terminal.reason === 'dead' && terminal.workerInstanceId === first?.workerInstanceId,
        ),
      timeoutMs: options.timeoutMs,
      description: `dead terminal for Worker ${first.workerInstanceId} after crash`,
    })

    resumed = await options.host.restartSession(first)
    if (
      resumed.sessionId !== first.sessionId ||
      resumed.taskId !== first.taskId ||
      resumed.agentId !== first.agentId ||
      resumed.workdir !== first.workdir ||
      resumed.messageStorePath !== first.messageStorePath ||
      resumed.runtimeSessionId !== runtimeSessionId ||
      resumed.workerInstanceId === first.workerInstanceId
    ) {
      throw new Error('valid resume changed stable identity or did not replace the Worker instance')
    }
    const rememberedNumber = String(options.num + 1)
    await acceptedPrompt(
      { session: resumed, num: options.num, timeoutMs: options.timeoutMs },
      {
        text: 'What number did I ask you to remember? Reply with that number plus 1 only.',
      },
      'resumed history prompt',
    )
    await waitForCompletedToken(
      { session: resumed, num: options.num, timeoutMs: options.timeoutMs },
      rememberedNumber,
      1,
    )
    if (
      options.host.localGatewayApplicable &&
      !options.host.localGatewayAttached(resumed.sessionId)
    ) {
      throw new Error('local gateway was not re-attached after resume')
    }
    const gatewayAfterResume = options.host.localGatewayApplicable
      ? await waitForGatewayRecords(resumed.sessionId, gatewayBeforeResume + 1)
      : 0

    const invalidAttempt = await options.host.openSessionAttempt(
      options.workspace,
      buildMissingRuntimeSessionId(runtimeSessionId),
    )
    if (
      invalidAttempt.status !== 'failed' ||
      !(invalidAttempt.error instanceof RuntimeWorkerResumeInvalidError) ||
      invalidAttempt.error.reason !== 'not_found'
    ) {
      throw new Error('invalid resume did not return structured not_found')
    }
    const residueClean = Object.values(invalidAttempt.residue).every((value) => value === false)
    if (!residueClean) {
      throw new Error(`invalid resume left residue: ${JSON.stringify(invalidAttempt.residue)}`)
    }
    result = {
      valid: {
        sessionId: first.sessionId,
        runtimeSessionId,
        originalWorkerInstanceId: first.workerInstanceId,
        resumedWorkerInstanceId: resumed.workerInstanceId,
        remembered: true,
      },
      invalid: { reason: 'not_found', residueClean: true },
      gateway: {
        applicable: options.host.localGatewayApplicable,
        beforeResume: gatewayBeforeResume,
        afterResume: gatewayAfterResume,
      },
      cleanupSessions: [first, resumed],
    }
  } catch (error) {
    scenarioError = error
  }

  const closeErrors: unknown[] = []
  for (const session of [resumed, first]) {
    if (!session) continue
    try {
      await session.close()
    } catch (error) {
      closeErrors.push(error)
    }
  }
  const cleanupSessions = [first, resumed].filter(
    (session): session is RuntimeVerificationSession => session !== undefined,
  )
  if (scenarioError && closeErrors.length > 0) {
    throw new RuntimeVerificationResumeScenarioFailure(
      new AggregateError([scenarioError, ...closeErrors], 'resume scenario and cleanup failed'),
      cleanupSessions,
    )
  }
  if (scenarioError) {
    throw new RuntimeVerificationResumeScenarioFailure(scenarioError, cleanupSessions)
  }
  if (closeErrors.length === 1) {
    throw new RuntimeVerificationResumeScenarioFailure(closeErrors[0], cleanupSessions)
  }
  if (closeErrors.length > 1) {
    throw new RuntimeVerificationResumeScenarioFailure(
      new AggregateError(closeErrors, 'resume session cleanup failed'),
      cleanupSessions,
    )
  }
  if (!result) throw new Error('resume scenario produced no result')
  return result
}

export async function runCloseScenario(options: {
  readonly session: Pick<RuntimeVerificationSession, 'handle' | 'readMessages' | 'close'>
  readonly num: number
  readonly timeoutMs: number
}): Promise<{
  readonly terminalReason: 'closed'
  readonly storeReadableAfterClose: true
  readonly cleanupOutcome: ReturnType<RuntimeVerificationSession['handle']['getCleanupOutcome']>
}> {
  const token = String(options.num)
  await acceptedPrompt(options, { text: `Reply with ${token} only.` }, 'close setup prompt')
  await waitForCompletedToken(options, token, 1)
  await options.session.close()
  const snapshot = await waitForRuntimeVerificationMessages({
    read: options.session.readMessages,
    accept: (current) => current.terminals.some((terminal) => terminal.reason === 'closed'),
    timeoutMs: options.timeoutMs,
    description: 'closed terminal in retained store',
  })
  return {
    terminalReason: snapshot.terminals.at(-1)!.reason as 'closed',
    storeReadableAfterClose: true,
    cleanupOutcome: options.session.handle.getCleanupOutcome(),
  }
}

export function buildMissingRuntimeSessionId(runtimeSessionId: string): string {
  if (!runtimeSessionId) throw new Error('Runtime session id is empty')
  const hex = createHash('sha256')
    .update(`beecodeai-invalid-resume:${runtimeSessionId}`)
    .digest('hex')
  if (/^\d{8}_\d+$/.test(runtimeSessionId)) {
    return `20991231_${Number.parseInt(hex.slice(0, 8), 16)}`
  }
  if (runtimeSessionId.startsWith('ses_')) return `ses_${hex.slice(0, runtimeSessionId.length - 4)}`
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
  if (runtimeSessionId.startsWith('session_')) return `session_${uuid}`
  return uuid
}
