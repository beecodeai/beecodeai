/**
 * Session 生命周期管理
 *
 * 提供 ensureSessionOpen 原语：确保 DB session 对应的 SDK session 正在运行。
 * 同时导出 markSessionFailed 和 computeSdkResume。
 */

import { getAgent } from '../db/agents'
import { getDatabase } from '../db/database'
import { getModelProvider } from '../db/model-providers'
import { getRepo } from '../db/repos'
import {
  closeSession,
  getLastConsumedEventId,
  getSession,
  openSession as openSessionDb,
  updateRuntimeSessionId,
} from '../db/sessions'
import { getTask } from '../db/tasks'
import { listTaskEvents } from '../handlers/task-event'
import type { CodexRuntimeSession } from '../runtime/codex/CodexRuntimeSession'
import { getRuntimeManager, type RuntimeManager } from '../runtime/manager'
import type { OpenCodeRuntimeSession } from '../runtime/opencode/OpenCodeRuntimeSession'
import type { SessionRegistry } from '../session/registry'
import type { FirstPromptContext } from './event-formatter'
import type { AgentContext } from './system-prompt'

export {
  computeSdkResume,
  createRuntimeSession,
  type ExtSessionConfig,
  type RuntimeSessionCreateOpts,
} from './runtime-session-factory'
export { markSessionFailed } from './session-failure'

import {
  computeSdkResume,
  createRuntimeSession,
  type ExtSessionConfig,
} from './runtime-session-factory'
import { markSessionFailed } from './session-failure'

export async function ensureSessionOpen(
  registry: SessionRegistry,
  sessionId: string,
): Promise<void> {
  const existing = registry.get(sessionId)
  if (existing) {
    if (existing.status === 'opening') {
      if (existing.openingPromise) {
        await existing.openingPromise
        return
      }
      existing.status = 'preparing'
    }
    if (existing.status === 'closing') return
    if (existing.status === 'preparing') {
      if (existing.openingPromise) {
        await existing.openingPromise
        return
      }
    } else return
  }

  const db = getDatabase()
  const session = getSession(db, sessionId)
  if (!session) throw new Error(`Session ${sessionId} not found in database`)

  if (session.ended_at !== null) {
    if (!existing) {
      try {
        registry.registerPlaceholder(sessionId)
      } catch {
        const e = registry.get(sessionId)
        if (e?.openingPromise) {
          await e.openingPromise
          return
        }
        if (e?.status !== 'preparing') return
      }
      const e = registry.get(sessionId)
      if (e && e.status !== 'opening') e.status = 'opening'
    }
    const entry = registry.get(sessionId)
    if (!entry) throw new Error(`Session ${sessionId} entry disappeared`)
    const promise = doReopen(registry, sessionId, session, db)
    entry.openingPromise = promise
    try {
      await promise
    } catch (error) {
      markSessionFailed(sessionId, String(error))
      throw error
    } finally {
      const e = registry.get(sessionId)
      if (e) e.openingPromise = undefined
    }
    return
  }

  if (!existing) {
    try {
      registry.registerPlaceholder(sessionId)
    } catch {
      /* 并发 */
    }
  }
  const entry2 = registry.get(sessionId)
  if (entry2?.status === 'preparing') {
    entry2.status = 'opening'
    entry2.openingPromise = doOpen(registry, sessionId, session, db)
    try {
      await entry2.openingPromise
    } catch (error) {
      markSessionFailed(sessionId, String(error))
      throw error
    } finally {
      const e = registry.get(sessionId)
      if (e) e.openingPromise = undefined
    }
  }
}

async function doReopen(
  registry: SessionRegistry,
  sessionId: string,
  session: { task_id: string; agent_id: string; workdir: string },
  db: ReturnType<typeof getDatabase>,
): Promise<void> {
  openSessionDb(db, sessionId)
  try {
    await doOpen(registry, sessionId, session, db)
  } catch (error) {
    try {
      closeSession(db, sessionId)
    } catch {
      /* ignore */
    }
    throw error
  }
  if (!registry.get(sessionId)) {
    try {
      closeSession(db, sessionId)
    } catch {
      /* ignore */
    }
    throw new Error(`Session ${sessionId} was closed during reopen`)
  }
}

async function doOpen(
  registry: SessionRegistry,
  sessionId: string,
  session: { task_id: string; agent_id: string; workdir: string },
  db: ReturnType<typeof getDatabase>,
): Promise<void> {
  const agent = getAgent(db, session.agent_id)
  const task = getTask(db, session.task_id)
  if (!agent) throw new Error(`Agent "${session.agent_id}" not found`)
  if (!task) throw new Error(`Task "${session.task_id}" not found`)
  const repo = getRepo(db, task.repo_id)
  if (!agent.provider_id) throw new Error(`Agent "${session.agent_id}" 未配置 provider_id`)

  const provider = getModelProvider(db, agent.provider_id)
  if (!provider) throw new Error(`Provider "${agent.provider_id}" 不存在`)
  let providerEnv: Record<string, string> = provider.env

  let context: AgentContext | undefined
  if (agent && repo) {
    context = {
      agent: { id: agent.id, display_name: agent.display_name, description: agent.description },
      repo: {
        id: repo.id,
        repo_type: repo.repo_type,
        git_url: repo.git_url,
        branch: repo.branch,
        description: repo.description,
        subdirectory: repo.subdirectory,
        local_path: repo.local_path,
      },
    }
  }

  const lastConsumedId = getLastConsumedEventId(db, sessionId)
  const initialEvents = listTaskEvents(session.task_id, lastConsumedId)
  const turnQueue = registry.attachTurnQueue(sessionId, initialEvents)

  const runtimeManager: RuntimeManager = getRuntimeManager()
  const runtimeType = (agent.runtime_type || 'claude') as string
  runtimeManager.requireSupported(runtimeType)

  const isResume = await computeSdkResume(db, sessionId, session.workdir, runtimeType)
  const firstPromptContext: FirstPromptContext = {
    task: { id: task.id, title: task.title },
    isResume,
  }

  if (runtimeType === 'opencode' && !providerEnv.OPENCODE_PROVIDER_ID && agent.provider_id) {
    providerEnv = { ...providerEnv, OPENCODE_PROVIDER_ID: agent.provider_id }
  }

  let extConfig: ExtSessionConfig | undefined
  if (runtimeType === 'codex' || runtimeType === 'opencode') {
    extConfig = {
      resolveExtSessionId: (sid) => getSession(db, sid)?.runtime_session_id || undefined,
      persistExtSessionId: (sid, rs) => {
        if (runtimeType === 'codex') {
          updateRuntimeSessionId(db, sid, (rs as CodexRuntimeSession).threadId)
        } else {
          updateRuntimeSessionId(db, sid, (rs as OpenCodeRuntimeSession).opencodeSessionId)
        }
      },
    }
  }

  await createRuntimeSession(
    {
      registry,
      sessionId,
      agentId: session.agent_id,
      taskId: session.task_id,
      workdir: session.workdir,
      context,
      providerEnv,
      firstPromptContext,
      turnQueue,
      runtimeType,
      isResume,
    },
    extConfig,
  )
}
