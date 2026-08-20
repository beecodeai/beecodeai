import {
  encodeSessionContext,
  initializeSessionContext,
  type SessionContext,
} from '../../src/session-context'

const DEFAULT_CONTEXT: SessionContext = {
  serverUrl: 'https://server.example.test',
  daemonUrl: 'http://127.0.0.1:9689',
  sessionId: 129746,
  agentId: 534104,
  taskId: 1028,
}

export function setTestSessionContext(overrides: Partial<SessionContext> = {}): void {
  initializeSessionContext({
    BEECODEAI_SESSION_CONTEXT: encodeSessionContext({ ...DEFAULT_CONTEXT, ...overrides }),
  })
}

export function clearTestSessionContext(): void {
  initializeSessionContext({})
}
