import type { DAEMON_EXECUTION_METHODS } from '../../src/methods.js'

export interface DaemonContractFixture {
  method: (typeof DAEMON_EXECUTION_METHODS)[number]
  validRequest: Record<string, unknown>
  invalidRequest: Record<string, unknown>
  validResponse: Record<string, unknown>
  invalidResponse: unknown
}
const session = { sessionId: 'session_a' }
export const DAEMON_CONTRACT_FIXTURES: readonly DaemonContractFixture[] = [
  {
    method: 'computer/health',
    validRequest: { computerId: 'computer_a' },
    invalidRequest: {},
    validResponse: { ok: true, computerId: 'computer_a' },
    invalidResponse: { ok: 'yes' },
  },
  {
    method: 'pullRequest/view',
    validRequest: { ...session, url: 'https://github.com/a/b/pull/1' },
    invalidRequest: { url: 'https://github.com/a/b/pull/1' },
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'pullRequest/merge',
    validRequest: { ...session, url: 'https://github.com/a/b/pull/1' },
    invalidRequest: { ...session, url: 'https://github.com/a/b/pull/1', privileged: true },
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'runtime/agent-self-test',
    validRequest: { agentId: 'a' },
    invalidRequest: {},
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'runtime/listModels',
    validRequest: {},
    invalidRequest: { computerId: 'client-selected' },
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'runtime/provider-self-test',
    validRequest: { providerId: 'p' },
    invalidRequest: {},
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'runtime/resource',
    validRequest: {},
    invalidRequest: { cached: true },
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'runtime/runtimeInfo',
    validRequest: {},
    invalidRequest: { cached: true },
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'runtime/usage',
    validRequest: { runtimeType: 'claude' },
    invalidRequest: {},
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'session/abandon',
    validRequest: session,
    invalidRequest: {},
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'session/cleanup',
    validRequest: session,
    invalidRequest: {},
    validResponse: { status: 'cleaned' },
    invalidResponse: { status: 'ok' },
  },
  {
    method: 'session/close',
    validRequest: session,
    invalidRequest: {},
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'session/contextUsage',
    validRequest: session,
    invalidRequest: {},
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'session/ensure',
    validRequest: { ...session, taskId: 't', agentId: 'a' },
    invalidRequest: session,
    validResponse: { status: 'accepted', lastStatus: 'preparing' },
    invalidResponse: {},
  },
  {
    method: 'session/eventsAvailable',
    validRequest: session,
    invalidRequest: {},
    validResponse: { status: 'accepted' },
    invalidResponse: {},
  },
  {
    method: 'session/gitStatus',
    validRequest: session,
    invalidRequest: {},
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'session/interrupt',
    validRequest: session,
    invalidRequest: {},
    validResponse: { interrupted: true },
    invalidResponse: {},
  },
  {
    method: 'session/messagesStream',
    validRequest: { ...session, afterSeq: 0 },
    invalidRequest: { sessionId: 'session_a', afterSeq: -1 },
    validResponse: { stream: 'text/event-stream' },
    invalidResponse: { stream: 'application/json' },
  },
  {
    method: 'session/status',
    validRequest: { session_ids: ['session_a'] },
    invalidRequest: { sessionId: 'session_a' },
    validResponse: { sessions: [] },
    invalidResponse: {},
  },
  {
    method: 'session/stop',
    validRequest: { ...session, reason: 'task_lifecycle' },
    invalidRequest: session,
    validResponse: { status: 'stopped' },
    invalidResponse: {},
  },
]
