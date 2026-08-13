import type { DAEMON_EXECUTION_METHODS } from '../../src/methods.js'

export interface DaemonContractFixture {
  method: (typeof DAEMON_EXECUTION_METHODS)[number]
  validRequest: Record<string, unknown>
  invalidRequest: Record<string, unknown>
  validResponse: Record<string, unknown>
  invalidResponse: unknown
}
const session = { session_id: 'session_a' }
export const DAEMON_CONTRACT_FIXTURES: readonly DaemonContractFixture[] = [
  {
    method: 'computer/health',
    validRequest: { computer_id: 'computer_a' },
    invalidRequest: {},
    validResponse: { ok: true, computer_id: 'computer_a' },
    invalidResponse: { ok: 'yes' },
  },
  {
    method: 'pull-request/view',
    validRequest: { ...session, url: 'https://github.com/a/b/pull/1' },
    invalidRequest: { url: 'https://github.com/a/b/pull/1' },
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'pull-request/merge',
    validRequest: { ...session, url: 'https://github.com/a/b/pull/1' },
    invalidRequest: { ...session, url: 'https://github.com/a/b/pull/1', privileged: true },
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'runtime/agent-self-test',
    validRequest: { agent_id: 'a' },
    invalidRequest: {},
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'runtime/models',
    validRequest: {},
    invalidRequest: { computer_id: 'client-selected' },
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'runtime/provider-self-test',
    validRequest: { provider_id: 'p' },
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
    method: 'runtime/runtime-info',
    validRequest: {},
    invalidRequest: { cached: true },
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'runtime/usage',
    validRequest: { runtime_type: 'claude' },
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
    method: 'session/context-usage',
    validRequest: session,
    invalidRequest: {},
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'session/ensure',
    validRequest: { ...session, task_id: 't', agent_id: 'a' },
    invalidRequest: session,
    validResponse: { status: 'accepted', last_status: 'preparing' },
    invalidResponse: {},
  },
  {
    method: 'session/events-available',
    validRequest: session,
    invalidRequest: {},
    validResponse: { status: 'accepted' },
    invalidResponse: {},
  },
  {
    method: 'session/git-status',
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
    method: 'session/messages-stream',
    validRequest: { ...session, after_seq: 0 },
    invalidRequest: { session_id: 'session_a', after_seq: -1 },
    validResponse: { stream: 'text/event-stream' },
    invalidResponse: { stream: 'application/json' },
  },
  {
    method: 'session/status',
    validRequest: { session_ids: ['session_a'] },
    invalidRequest: { session_id: 'session_a' },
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
