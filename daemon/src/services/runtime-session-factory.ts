/**
 * Runtime Session Factory — 统一 Runtime Session 创建
 *
 * 消除 Claude/Codex/OpenCode 三套重复逻辑。
 */

import type { getDatabase } from '../db/database'
import type { IRuntimeSession } from '../runtime/interface'
import { getRuntimeManager, type RuntimeManager } from '../runtime/manager'
import type { SessionRegistry } from '../session/registry'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { consumeEvents } from './event-consumer'
import type { FirstPromptContext } from './event-formatter'
import type { AgentContext } from './system-prompt'

export interface RuntimeSessionCreateOpts {
  registry: SessionRegistry
  sessionId: string
  agentId: string
  taskId: string
  workdir: string
  context: AgentContext | undefined
  providerEnv: Record<string, string>
  firstPromptContext: FirstPromptContext
  turnQueue: TurnQueue<QueuedTaskEvent>
  runtimeType: string
  isResume: boolean
}

export interface ExtSessionConfig {
  resolveExtSessionId: (sessionId: string) => string | undefined
  persistExtSessionId: (sessionId: string, runtimeSession: IRuntimeSession) => void
}

export async function createRuntimeSession(
  opts: RuntimeSessionCreateOpts,
  extConfig?: ExtSessionConfig,
): Promise<void> {
  const {
    registry,
    sessionId,
    agentId,
    taskId,
    workdir,
    context,
    providerEnv,
    firstPromptContext,
    turnQueue,
    runtimeType,
    isResume,
  } = opts

  const runtimeManager: RuntimeManager = getRuntimeManager()
  const runtime = runtimeManager.getRuntime(runtimeType)
  if (!runtime) throw new Error(`Runtime "${runtimeType}" not registered in RuntimeManager`)

  const promptStream = consumeEvents({
    sessionId,
    agentId,
    turnQueue,
    firstPromptContext,
    onTurnStart: () => registry.markTurnRunning(sessionId),
  })

  const extSessionId = extConfig
    ? isResume
      ? extConfig.resolveExtSessionId(sessionId) || undefined
      : undefined
    : undefined

  const runtimeSession = await runtime.createSession({
    sessionId,
    workdir,
    agentId,
    taskId,
    agentContext: context,
    providerEnv,
    input: promptStream,
    ...(extSessionId ? { extSessionId } : {}),
  })

  if (extConfig && !extSessionId) extConfig.persistExtSessionId(sessionId, runtimeSession)

  registry.openSession({
    sessionId,
    agentId,
    taskId,
    runtimeSession,
    runtimeType,
    firstPromptContext,
    initialEvents: [],
  })
}

export async function computeSdkResume(
  _db: ReturnType<typeof getDatabase>,
  sessionId: string,
  workdir: string,
  runtimeType: string,
): Promise<boolean> {
  const runtime = getRuntimeManager().getRuntime(runtimeType)
  return runtime?.canResume ? runtime.canResume(sessionId, workdir) : false
}
