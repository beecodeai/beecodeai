import type { DAEMON_EXECUTION_METHODS } from '../../src/methods.js'

export interface DaemonContractFixture {
  method: (typeof DAEMON_EXECUTION_METHODS)[number]
  validRequest: Record<string, unknown>
  invalidRequest: Record<string, unknown>
  validResponse: Record<string, unknown>
  invalidResponse: unknown
}
const session = { sessionId: 'session_a' }
const pullRequestRef = {
  platform: 'github',
  host: 'github.com',
  repositoryPath: 'a/b',
  number: 1,
  canonicalUrl: 'https://github.com/a/b/pull/1',
}
export const DAEMON_CONTRACT_FIXTURES: readonly DaemonContractFixture[] = [
  {
    method: 'runtime/install',
    validRequest: { runtimeType: 'claude' },
    invalidRequest: {},
    validResponse: { installing: true },
    invalidResponse: null,
  },
  {
    method: 'pullRequest/view',
    validRequest: { ...session, ref: pullRequestRef },
    invalidRequest: { ...session, url: 'https://github.com/a/b/pull/1' },
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'pullRequest/merge',
    validRequest: { ...session, ref: pullRequestRef },
    invalidRequest: { ...session, ref: pullRequestRef, privileged: true },
    validResponse: {},
    invalidResponse: null,
  },
  {
    method: 'pullRequest/create',
    validRequest: {
      sessionId: 'session_a',
      title: 'Add feature',
      body: 'body',
      base: 'main',
      head: 'feature',
      draft: false,
    },
    invalidRequest: { sessionId: 'session_a', title: '', draft: false },
    validResponse: { canonicalUrl: 'https://github.com/a/b/pull/1' },
    invalidResponse: { canonicalUrl: 'not-a-url' },
  },
  {
    method: 'agent/modelOptions',
    validRequest: { runtimeType: 'claude' },
    invalidRequest: { computerId: 'client-selected' },
    validResponse: {
      modelApis: ['anthropic.messages'],
      reasoningEfforts: [null],
      toolsModes: ['ptc', 'native'],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '',
      },
    },
    invalidResponse: null,
  },
  {
    method: 'codebuddy/authStart',
    validRequest: {
      attemptId: '11111111-1111-4111-8111-111111111111',
      environment: 'internal',
    },
    invalidRequest: { environment: 'enterprise' },
    validResponse: {
      attemptId: '11111111-1111-4111-8111-111111111111',
      authUrl: 'https://auth.example.test/login',
      expiresAt: 1,
    },
    invalidResponse: {
      attemptId: 'invalid',
      authUrl: 'not-a-url',
      expiresAt: 0,
    },
  },
  {
    method: 'codebuddy/authStatus',
    validRequest: { attemptId: '11111111-1111-4111-8111-111111111111' },
    invalidRequest: { attemptId: 'invalid' },
    validResponse: { status: 'pending' },
    invalidResponse: { status: 'unknown' },
  },
  {
    method: 'codebuddy/authCancel',
    validRequest: { attemptId: '11111111-1111-4111-8111-111111111111' },
    invalidRequest: { attemptId: 'invalid' },
    validResponse: { cancelled: true },
    invalidResponse: { cancelled: 'yes' },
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
    method: 'skill/list',
    validRequest: {},
    invalidRequest: { cached: true },
    validResponse: { items: [{ name: 'review', description: '检查改动。' }] },
    invalidResponse: { items: {} },
  },
  {
    method: 'skill/read',
    validRequest: { skillName: 'review' },
    invalidRequest: {},
    validResponse: { stream: 'text/markdown' },
    invalidResponse: { stream: 'application/json' },
  },
  {
    method: 'usage/ccusageInstall',
    validRequest: {},
    invalidRequest: { cached: true },
    validResponse: { installing: true },
    invalidResponse: null,
  },
  {
    method: 'usage/ccusageStatus',
    validRequest: {},
    invalidRequest: { cached: true },
    validResponse: { installable: true, available: false, installing: false },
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
    method: 'task/cleanup',
    validRequest: { taskId: 'task_a' },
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
    method: 'session/runtimeInfo',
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
    validRequest: { sessionIds: ['session_a'] },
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
  {
    method: 'workfile/read',
    validRequest: { canonicalPath: '/work/task/report.md' },
    invalidRequest: {},
    validResponse: { stream: 'application/octet-stream' },
    invalidResponse: { stream: 'application/json' },
  },
  {
    method: 'workfile/validate',
    validRequest: { sessionId: 'session_a', candidatePath: './report.md' },
    invalidRequest: { sessionId: 'session_a' },
    validResponse: {
      canonicalPath: '/work/task/report.md',
      filename: 'report.md',
    },
    invalidResponse: { filename: 'report.md' },
  },
]
