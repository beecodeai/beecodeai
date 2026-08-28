const GOOSE_TASK_SCOPE_PREFIX = 'beecodeai-task:'

/** Goose session ids are only unique inside one GOOSE_PATH_ROOT. */
export function encodeGooseSessionIdentity(taskId: number, nativeSessionId: string): string {
  if (!Number.isSafeInteger(taskId) || taskId <= 0) throw new Error('taskId must be positive')
  if (!nativeSessionId) throw new Error('Goose native session id must not be empty')
  return `${GOOSE_TASK_SCOPE_PREFIX}${taskId}:${nativeSessionId}`
}

/** Legacy checkpoints stored the unscoped Goose id and remain resumable. */
export function decodeGooseSessionIdentity(taskId: number, runtimeSessionId: string): string {
  if (!runtimeSessionId.startsWith(GOOSE_TASK_SCOPE_PREFIX)) return runtimeSessionId
  const separator = runtimeSessionId.indexOf(':', GOOSE_TASK_SCOPE_PREFIX.length)
  if (separator === -1) throw new Error('Invalid scoped Goose session identity')
  const identityTaskId = Number(runtimeSessionId.slice(GOOSE_TASK_SCOPE_PREFIX.length, separator))
  if (identityTaskId !== taskId) {
    throw new Error(`Goose session identity belongs to task ${identityTaskId}, not task ${taskId}`)
  }
  const nativeSessionId = runtimeSessionId.slice(separator + 1)
  if (!nativeSessionId) throw new Error('Invalid scoped Goose session identity')
  return nativeSessionId
}
