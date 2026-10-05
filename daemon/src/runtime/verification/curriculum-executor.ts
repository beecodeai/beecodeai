import { existsSync } from 'node:fs'
import { MANAGED_RUNTIME_MANIFEST } from '../managed-runtime-manifest'
import type {
  RuntimeVerificationScenarioExecution,
  RuntimeVerificationScenarioExecutor,
} from './curriculum'
import { RuntimeVerificationScenarioFailure } from './curriculum'
import type { RuntimeVerificationSession } from './host'
import { inspectRuntimeVerificationMessages } from './message-observer'
import { createRuntimeVerificationProcessObserver } from './process-probe'
import type { RuntimeVerificationCleanupEvidence } from './report'
import {
  RuntimeVerificationResumeScenarioFailure,
  runCloseScenario,
  runInterruptScenario,
  runOpenFirstTurnScenario,
  runResumeScenario,
  runSteerActiveTurnScenario,
  runToolCallScenario,
} from './scenarios'

export const executeRuntimeVerificationScenario: RuntimeVerificationScenarioExecutor = async (
  options,
) => {
  if (options.name === 'resume-contract') {
    try {
      const { cleanupSessions, ...evidence } = await runResumeScenario(options)
      return await resumeExecution(cleanupSessions, evidence)
    } catch (error) {
      if (!(error instanceof RuntimeVerificationResumeScenarioFailure)) throw error
      throw new RuntimeVerificationScenarioFailure(
        error.cause,
        await resumeExecution(error.cleanupSessions, undefined),
      )
    }
  }

  const session = await options.host.openSession(options.workspace)
  let evidence: unknown
  let scenarioError: unknown
  try {
    if (options.name === 'open-first-turn') {
      evidence = await runOpenFirstTurnScenario({ ...options, session })
    } else if (options.name === 'tool-call-contract') {
      evidence = await runToolCallScenario({ ...options, session })
    } else if (options.name === 'steer-active-turn') {
      const processObserver = createRuntimeVerificationProcessObserver({
        rootPid: requiredWorkerPid(session),
      })
      evidence = await runSteerActiveTurnScenario({
        ...options,
        session,
        waitStarted: async () => {
          await processObserver.waitForNewDescendants(options.timeoutMs)
        },
        midTurnInput: MANAGED_RUNTIME_MANIFEST[options.host.runtimeType].midTurnInput,
      })
    } else if (options.name === 'interrupt-contract') {
      const processObserver = createRuntimeVerificationProcessObserver({
        rootPid: requiredWorkerPid(session),
      })
      evidence = await runInterruptScenario({ ...options, session, processObserver })
    } else {
      evidence = await runCloseScenario({ ...options, session })
    }
  } catch (error) {
    scenarioError = error
  }

  let closeError: unknown
  try {
    await session.close()
  } catch (error) {
    closeError = error
  }
  const execution = await executionResult(session, evidence)
  if (scenarioError && closeError) {
    throw new RuntimeVerificationScenarioFailure(
      new AggregateError([scenarioError, closeError], 'scenario and cleanup failed'),
      execution,
    )
  }
  if (scenarioError) throw new RuntimeVerificationScenarioFailure(scenarioError, execution)
  if (closeError) throw new RuntimeVerificationScenarioFailure(closeError, execution)
  return execution
}

function requiredWorkerPid(session: RuntimeVerificationSession): number {
  if (session.workerPid === null) throw new Error('Runtime Worker PID is unavailable')
  return session.workerPid
}

async function resumeExecution(
  sessions: readonly RuntimeVerificationSession[],
  evidence: unknown,
): Promise<RuntimeVerificationScenarioExecution> {
  return {
    evidence,
    invariantViolations: sessions.flatMap(
      (session) => inspectRuntimeVerificationMessages(session.readMessages()).invariantViolations,
    ),
    cleanup: await Promise.all(
      sessions.map((session) => collectRuntimeVerificationCleanupEvidence(session)),
    ),
  }
}

async function executionResult(
  session: RuntimeVerificationSession,
  evidence: unknown,
): Promise<RuntimeVerificationScenarioExecution> {
  const snapshot = inspectRuntimeVerificationMessages(session.readMessages())
  return {
    evidence,
    invariantViolations: snapshot.invariantViolations,
    cleanup: [await collectRuntimeVerificationCleanupEvidence(session)],
  }
}

export async function collectRuntimeVerificationCleanupEvidence(
  session: RuntimeVerificationSession,
  options: {
    readonly platform?: NodeJS.Platform
    readonly isProcessGroupAlive?: (leaderPid: number) => boolean
  } = {},
): Promise<RuntimeVerificationCleanupEvidence> {
  const platform = options.platform ?? process.platform
  const leaseClean = !existsSync(`${session.messageStorePath}.writer-lease`)
  if (platform === 'linux') {
    const workerClean = session.workerPid !== null && !isProcessAlive(session.workerPid)
    if ('fallbackReason' in session.scope) {
      const processGroupClean =
        session.workerPid !== null &&
        !(options.isProcessGroupAlive ?? isProcessGroupAlive)(session.workerPid)
      return {
        kind: 'pgid',
        queries: [
          { what: `session ${session.sessionId} process group exited`, result: processGroupClean },
          { what: `session ${session.sessionId} writer lease removed`, result: leaseClean },
          { what: `session ${session.sessionId} Worker exited`, result: workerClean },
        ],
        verdict: processGroupClean && leaseClean && workerClean ? 'clean' : 'residual',
      }
    }
    const scopeClean = !(await session.scope.isAlive())
    return {
      kind: 'cgroup',
      queries: [
        { what: `session ${session.sessionId} cgroup removed`, result: scopeClean },
        { what: `session ${session.sessionId} writer lease removed`, result: leaseClean },
        { what: `session ${session.sessionId} Worker exited`, result: workerClean },
      ],
      verdict: scopeClean && leaseClean && workerClean ? 'clean' : 'residual',
    }
  }
  if (platform === 'darwin') {
    const processGroupClean =
      session.workerPid !== null &&
      !(options.isProcessGroupAlive ?? isProcessGroupAlive)(session.workerPid)
    return {
      kind: 'pgid',
      queries: [
        { what: `session ${session.sessionId} process group exited`, result: processGroupClean },
        { what: `session ${session.sessionId} writer lease removed`, result: leaseClean },
      ],
      verdict: processGroupClean && leaseClean ? 'clean' : 'residual',
    }
  }
  const workerClean = session.workerPid !== null && !isProcessAlive(session.workerPid)
  return {
    kind: 'windows-process',
    queries: [
      { what: `session ${session.sessionId} Worker exited`, result: workerClean },
      { what: `session ${session.sessionId} writer lease removed`, result: leaseClean },
    ],
    verdict: workerClean && leaseClean ? 'clean' : 'residual',
  }
}

function isProcessGroupAlive(leaderPid: number): boolean {
  try {
    process.kill(-leaderPid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
