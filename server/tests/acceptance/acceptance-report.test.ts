import { expect, it } from 'vitest'
import type { AcceptanceCaseRecord, AcceptanceRunRecord } from '../../src/acceptance-contract.js'
import { buildAcceptanceReport } from '../../src/acceptance-report.js'

const run: AcceptanceRunRecord = {
  id: 7,
  profile: 'quick',
  rounds: 1,
  targets: [
    {
      computerId: 3,
      runtimeType: 'claude',
      model: { kind: 'provider', providerId: 5 },
    },
  ],
  status: 'completed',
  environment: {
    serverBuildId: 'server-build',
    computers: [
      {
        computerId: 3,
        instanceId: 'instance-1',
        buildId: 'daemon-build',
        platform: 'linux',
        arch: 'x64',
        runtimes: [{ runtimeType: 'claude', version: '1.2.3' }],
      },
    ],
  },
  ownedResources: { agentIds: [], tasks: [], sessionIds: [], workfileIds: [] },
  summary: { total: 2, passed: 1, failed: 1, formalEligible: false },
  cleanup: {
    failureCount: 2,
    lastFailure: {
      at: 3,
      error: { code: 'CleanupFailed', message: 'Daemon cleanup was not confirmed' },
    },
    confirmedAt: 4,
  },
  error: null,
  createdAt: 1,
  updatedAt: 4,
  startedAt: 2,
  cancelRequestedAt: null,
  cleanupStartedAt: 3,
  completedAt: 4,
  detailPrunedAt: null,
}

const cases: AcceptanceCaseRecord[] = [
  {
    id: 10,
    runId: 7,
    scope: 'target',
    scenario: 'kickoff',
    status: 'passed',
    targetIndex: 0,
    round: 1,
    computerId: null,
    representativeTargetIndex: null,
    prompt: 'Reply with the requested nonce.',
    evidence: { runtimeSessionId: 'runtime-1' },
    error: null,
    taskId: 20,
    sessionId: 30,
    createdAt: 1,
    updatedAt: 2,
    startedAt: 1,
    completedAt: 2,
  },
  {
    id: 11,
    runId: 7,
    scope: 'target',
    scenario: 'close-and-cleanup',
    status: 'failed',
    targetIndex: 0,
    round: 1,
    computerId: null,
    representativeTargetIndex: null,
    prompt: 'Finish the turn and wait for the user to close the Session.',
    evidence: null,
    error: { code: 'CleanupFailed', message: 'Daemon cleanup was not confirmed' },
    taskId: 21,
    sessionId: 31,
    createdAt: 1,
    updatedAt: 2,
    startedAt: 1,
    completedAt: 2,
  },
]

it('renders one deterministic report from structured run and case facts', () => {
  const report = buildAcceptanceReport({ run, cases })
  expect(report.summary).toEqual({ total: 2, passed: 1, failed: 1, formalEligible: false })
  expect(report.markdown).toContain('# Runtime suite 验收报告 #7')
  expect(report.markdown).toContain('`linux/x64`')
  expect(report.markdown).toContain('`claude@1.2.3`')
  expect(report.markdown).toContain('`provider:5`')
  expect(report.markdown).toContain('`kickoff` | passed')
  expect(report.markdown).toContain('CleanupFailed')
  expect(report.markdown).toContain('Cleanup retries：2')
  expect(report.markdown).toContain('Daemon cleanup was not confirmed')
  expect(report.markdown).toContain('Cleanup confirmed at：4')
  expect(report.markdown).toContain('Reply with the requested nonce.')
  expect(report.markdown).toContain('## 复现')
})

it('uses the frozen summary when detailed cases were pruned', () => {
  const report = buildAcceptanceReport({
    run: { ...run, detailPrunedAt: 10 },
    cases: [],
  })
  expect(report.summary).toEqual(run.summary)
  expect(report.markdown).toContain('详细 case 已按保留策略清理')
})
