import type { ResourceFact, WorkdirFact } from '@/components/chat/session-info-sheet'
import type { ComputerHealthEntry } from '@/services/computer-store'
import type { SessionStatusEntry } from '@/services/session-status-store'

function failureFact(
  errorCode: string | null,
  message: string | null,
): Extract<WorkdirFact, { status: 'offline' | 'deleted' | 'error' }> {
  const resolvedMessage = message ?? '运行事实不可用'
  if (errorCode === 'ComputerOffline') return { status: 'offline', message: resolvedMessage }
  if (errorCode === 'ComputerDeleted' || errorCode === 'ComputerNotFound') {
    return { status: 'deleted', message: resolvedMessage }
  }
  return { status: 'error', message: resolvedMessage }
}

export function deriveWorkdirFact(entry: SessionStatusEntry | undefined): WorkdirFact {
  if (!entry || entry.loading) return { status: 'loading' }
  if (entry.error) return failureFact(entry.errorCode, entry.error)
  if (!entry.value) return { status: 'error', message: 'Session 状态不可用' }
  if (entry.value.runtimePresent) return { status: 'available', value: entry.value.workdir }
  return { status: 'unavailable', reason: entry.value.lastStatus }
}

export function deriveResourceFact(
  entry: ComputerHealthEntry | undefined,
  sessionId: number,
): ResourceFact {
  if (!entry || entry.loading) return { status: 'loading' }
  // 资源详情 = 设备内省读（owner + 超管）；非 owner 给可读空态，不显示错误
  if (entry.errorCode === 'PermissionDenied')
    return { status: 'hidden', message: '资源详情仅负责人可见' }

  const session = entry.resource?.sessions.find((item) => item.sessionId === sessionId)
  if (entry.error) {
    if (session && entry.fetchedAt !== null) {
      return {
        status: 'stale',
        currentBytes: session.memory.currentBytes,
        processCount: session.pids.current,
        fetchedAt: entry.fetchedAt,
        message: entry.error,
      }
    }
    if (entry.reachability === 'offline') return { status: 'offline', message: entry.error }
    return failureFact(entry.errorCode, entry.error)
  }

  if (!session) return { status: 'empty' }
  return {
    status: 'available',
    currentBytes: session.memory.currentBytes,
    processCount: session.pids.current,
  }
}
