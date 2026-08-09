/** Single owner for task-driven session delivery and lifecycle convergence. */

import { getAgent } from '../db/agents'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import {
  abandonSession,
  closeSessionIfNull,
  getSession,
  listSessions,
  listUnfinishedSessions,
  type SessionRow,
  updateEndedReason,
} from '../db/sessions'
import { getTask } from '../db/tasks'
import { broadcastSessionCreated, broadcastSessionUpdated } from '../handlers/broadcast'
import type { TaskEvent } from '../schemas/task-events'
import type { SessionRegistry } from '../session/registry'
import { getRegistry } from '../session/registry-instance'
import { openAgentSessionSlot } from './agent-session-starter'
import { isExternalAgent } from './external-agent'
import { openSessionRuntime } from './session-lifecycle'
import { toSessionRowOut } from './session-status'
import { writeSystemComment } from './system-comment'

export interface CommittedEventOptions {
  wakeAgents?: boolean
}

const coordinators = new WeakMap<SessionRegistry, TaskSessionCoordinator>()

export function getTaskSessionCoordinator(registry: SessionRegistry): TaskSessionCoordinator {
  let coordinator = coordinators.get(registry)
  if (!coordinator) {
    coordinator = new TaskSessionCoordinator(registry)
    coordinators.set(registry, coordinator)
  }
  return coordinator
}

/** Production convenience used by task-event handlers after a successful commit. */
export function coordinateCommittedTaskEvents(
  events: TaskEvent[],
  options?: CommittedEventOptions,
): Promise<void> {
  try {
    return getTaskSessionCoordinator(getRegistry()).onTaskEventsCommitted(events, options)
  } catch {
    // Some isolated unit tests intentionally do not initialize the process registry.
    return Promise.resolve()
  }
}

export class TaskSessionCoordinator {
  private readonly wakeInFlight = new Map<string, Promise<void>>()

  constructor(private readonly registry: SessionRegistry) {}

  /** Deliver a committed batch immediately, then converge lifecycle once per task-agent slot. */
  async onTaskEventsCommitted(
    events: TaskEvent[],
    options: CommittedEventOptions = {},
  ): Promise<void> {
    const eventsByTask = new Map<string, TaskEvent[]>()
    for (const event of events) {
      const taskEvents = eventsByTask.get(event.task_id)
      if (taskEvents) taskEvents.push(event)
      else eventsByTask.set(event.task_id, [event])
    }

    await Promise.all(
      [...eventsByTask].map(([taskId, taskEvents]) =>
        this.handleTaskEvents(taskId, taskEvents, options),
      ),
    )
  }

  /** Explicit compensation for membership RPC retries that produced no new event. */
  async reconcileTaskMembership(taskId: string): Promise<void> {
    const db = getDatabase()
    const task = getTask(db, taskId)
    if (!task) return
    const activeAgentIds = task.status === 'open' ? new Set(task.agent_ids) : new Set<string>()
    await this.stopInactiveSessions(db, taskId, activeAgentIds, 'agent_paused')
    await Promise.all([...activeAgentIds].map((agentId) => this.wakeAgentSession(taskId, agentId)))
  }

  /** Ensure one active task-agent slot has a ready Session. */
  ensureAgentSessionReady(taskId: string, agentId: string): Promise<void> {
    return this.wakeAgentSession(taskId, agentId)
  }

  async stopSession(
    sessionId: string,
    intent: 'close' | 'abandon',
  ): Promise<SessionRow | undefined> {
    const db = getDatabase()
    const session = getSession(db, sessionId)
    if (!session) return undefined
    if (session.ended_at === null) {
      await this.registry.close(session.id, { closeCause: 'manual' })
    }

    if (intent === 'abandon') {
      const abandoned = abandonSession(db, sessionId)
      if (!abandoned) return undefined
      broadcastSessionUpdated(toSessionRowOut(this.registry, abandoned))
      return abandoned
    }

    const closed = closeSessionIfNull(db, sessionId)
    let fresh = closed ?? getSession(db, sessionId)
    if (!fresh || fresh.ended_at === null) return undefined
    let reasonChanged = false
    if (fresh.ended_reason === null) {
      updateEndedReason(db, sessionId, 'closed')
      fresh = getSession(db, sessionId) ?? { ...fresh, ended_reason: 'closed' }
      reasonChanged = true
    }
    if (closed || reasonChanged) {
      broadcastSessionUpdated(toSessionRowOut(this.registry, fresh))
    }
    return fresh
  }

  async restoreUnfinishedSessions(): Promise<void> {
    const db = getDatabase()
    const taskIds = new Set(listUnfinishedSessions(db).map((session) => session.task_id))
    await Promise.all([...taskIds].map((taskId) => this.reconcileTaskMembership(taskId)))
  }

  private async handleTaskEvents(
    taskId: string,
    events: TaskEvent[],
    options: CommittedEventOptions,
  ): Promise<void> {
    const db = getDatabase()
    const task = getTask(db, taskId)
    if (!task) return

    const activeAgentIds = task.status === 'open' ? new Set(task.agent_ids) : new Set<string>()
    const wakeAgentIds = new Set<string>()
    const sessions = listSessions(db, { taskId })
    const stopsTask = events.some(
      (event) => event.type === 'task_closed' || event.type === 'task_reopened',
    )

    // Lifecycle events must reach the existing session before it is stopped, so privilege-off and
    // close/reopen state are visible immediately. Other events only go to agents still active.
    for (const session of sessions) {
      if (session.ended_at !== null || (!stopsTask && !activeAgentIds.has(session.agent_id)))
        continue
      const entry = this.registry.get(session.id)
      if (entry?.turnQueue) {
        for (const event of events) this.registry.enqueue(session.id, event)
      } else if (!entry) {
        // An unfinished DB row without a registry entry must be restored to receive the batch.
        wakeAgentIds.add(session.agent_id)
      }
    }

    const hasMembershipChange = events.some((event) => event.type === 'agents_updated')
    if (hasMembershipChange || stopsTask) {
      await this.stopInactiveSessions(
        db,
        taskId,
        activeAgentIds,
        stopsTask ? 'task_lifecycle' : 'agent_paused',
      )
    }

    const wakesFromEvent =
      options.wakeAgents !== false &&
      events.some(
        (event) =>
          event.type === 'comment' ||
          event.type === 'stage_changed' ||
          event.type === 'workflow_action' ||
          event.type === 'agents_updated' ||
          event.type === 'task_triggered',
      )
    if (wakesFromEvent) {
      for (const agentId of activeAgentIds) wakeAgentIds.add(agentId)
    }

    await Promise.all([...wakeAgentIds].map((agentId) => this.wakeAgentSession(taskId, agentId)))
  }

  private wakeAgentSession(taskId: string, agentId: string): Promise<void> {
    const key = `${taskId}\0${agentId}`
    const existing = this.wakeInFlight.get(key)
    if (existing) return existing

    const wake = this.doWakeAgentSession(taskId, agentId).finally(() => {
      if (this.wakeInFlight.get(key) === wake) this.wakeInFlight.delete(key)
    })
    this.wakeInFlight.set(key, wake)
    return wake
  }

  private async doWakeAgentSession(taskId: string, agentId: string): Promise<void> {
    const db = getDatabase()
    const task = getTask(db, taskId)
    if (task?.status !== 'open' || !task.agent_ids.includes(agentId)) return
    if (isExternalAgent(getAgent(db, agentId))) return

    await openAgentSessionSlot(
      this.registry,
      db,
      taskId,
      agentId,
      openSessionRuntime,
      broadcastSessionCreated,
      { onPrepareErrors: writeSystemComment },
    )
  }

  private async stopInactiveSessions(
    db: DrizzleDb,
    taskId: string,
    activeAgentIds: Set<string>,
    closeCause: 'agent_paused' | 'task_lifecycle',
  ): Promise<void> {
    const sessions = listSessions(db, { taskId })
    const inactiveAgentIds = new Set(
      sessions
        .filter((session) => session.ended_at === null && !activeAgentIds.has(session.agent_id))
        .map((session) => session.agent_id),
    )
    for (const key of this.wakeInFlight.keys()) {
      if (!key.startsWith(`${taskId}\0`)) continue
      const agentId = key.slice(taskId.length + 1)
      if (!activeAgentIds.has(agentId)) inactiveAgentIds.add(agentId)
    }
    await Promise.all(
      [...inactiveAgentIds].map((agentId) => this.stopAgentSlot(db, taskId, agentId, closeCause)),
    )
  }

  private async stopAgentSlot(
    db: DrizzleDb,
    taskId: string,
    agentId: string,
    closeCause: 'agent_paused' | 'task_lifecycle',
  ): Promise<void> {
    const wake = this.wakeInFlight.get(`${taskId}\0${agentId}`)
    if (wake) await wake.catch(() => undefined)
    const active = listSessions(db, { taskId, agentId }).filter(
      (session) => session.ended_at === null,
    )
    await Promise.all(active.map((session) => this.stopSessionRow(db, session, closeCause)))
  }

  private async stopSessionRow(
    db: DrizzleDb,
    session: SessionRow,
    closeCause: 'agent_paused' | 'task_lifecycle',
  ): Promise<void> {
    await this.closeRuntime(session, closeCause)
    const closed = closeSessionIfNull(db, session.id)
    if (closed) broadcastSessionUpdated(toSessionRowOut(this.registry, closed))
  }

  private async closeRuntime(
    session: SessionRow,
    closeCause: 'agent_paused' | 'task_lifecycle' | 'manual',
  ): Promise<void> {
    try {
      await this.registry.close(session.id, { closeCause })
    } catch (error) {
      console.error(
        `[task-session-coordinator] failed to close session ${session.id} ` +
          `for ${closeCause}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
}
