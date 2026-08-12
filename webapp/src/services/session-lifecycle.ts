import { isOutcomeUnknown } from '@/services/central-mutation.js'

export type ComputerReachability = 'online' | 'offline' | 'deleted' | 'unknown'

export type SessionOperationResult =
  | { kind: 'accepted'; result: unknown }
  | { kind: 'failed'; code: string; message: string }
  | { kind: 'unknown'; code: string; message: string }

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) return String(error.code)
  return 'UnknownError'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function readComputerReachability(
  read: () => Promise<unknown>,
): Promise<ComputerReachability> {
  try {
    await read()
    return 'online'
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ComputerOffline') return 'offline'
    if (code === 'ComputerDeleted' || code === 'ComputerNotFound') return 'deleted'
    return 'unknown'
  }
}

export async function executeSessionLifecycleMutation(input: {
  mutate: () => Promise<unknown>
  refreshSession: () => Promise<unknown>
  refreshReachability: () => Promise<unknown>
}): Promise<SessionOperationResult> {
  let operation: SessionOperationResult
  try {
    operation = { kind: 'accepted', result: await input.mutate() }
  } catch (error) {
    operation = isOutcomeUnknown(error)
      ? { kind: 'unknown', code: errorCode(error), message: errorMessage(error) }
      : { kind: 'failed', code: errorCode(error), message: errorMessage(error) }
  }
  await Promise.allSettled([input.refreshSession(), input.refreshReachability()])
  return operation
}
