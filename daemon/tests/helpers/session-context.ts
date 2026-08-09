import {
  encodeSessionContext,
  initializeSessionContext,
  type SessionContext,
} from '../../src/session-context'

const DEFAULT_CONTEXT: SessionContext = {
  daemonUrl: 'http://127.0.0.1:9689',
  agentId: 'example',
  taskId: 'test-task',
}

export function setTestSessionContext(overrides: Partial<SessionContext> = {}): void {
  initializeSessionContext(encodeSessionContext({ ...DEFAULT_CONTEXT, ...overrides }))
}

export function clearTestSessionContext(): void {
  initializeSessionContext()
}
