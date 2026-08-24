import { expect, it, vi } from 'vitest'
import type {
  AcceptanceEnvironment,
  AcceptanceRunRecord,
  AcceptanceTarget,
} from '../../src/acceptance-contract.js'
import { AcceptanceService } from '../../src/acceptance-service.js'

const targets: AcceptanceTarget[] = [
  {
    computerId: 1,
    runtimeType: 'claude',
    model: { kind: 'builtin', modelId: 'sonnet' },
  },
]
const environment: AcceptanceEnvironment = {
  serverBuildId: 'server-build',
  computers: [
    {
      computerId: 1,
      instanceId: 'instance-1',
      buildId: 'daemon-build',
      platform: 'linux',
      arch: 'x64',
      runtimes: [{ runtimeType: 'claude', version: '1.0.0' }],
    },
  ],
}
const run: AcceptanceRunRecord = {
  id: 4,
  profile: 'quick',
  rounds: 1,
  targets,
  status: 'queued',
  environment,
  ownedResources: { agentIds: [], tasks: [], sessionIds: [], workfileIds: [] },
  summary: { total: 0, passed: 0, failed: 0, formalEligible: false },
  cleanup: { failureCount: 0, lastFailure: null, confirmedAt: null },
  error: null,
  createdAt: 10,
  updatedAt: 10,
  startedAt: null,
  cancelRequestedAt: null,
  cleanupStartedAt: null,
  completedAt: null,
  detailPrunedAt: null,
}

function dependencies() {
  return {
    repository: {
      getReportSnapshot: vi.fn(async () => ({ run, cases: [] })),
      listRuns: vi.fn(async () => [run]),
    },
    engine: {
      start: vi.fn(async () => run),
      cancel: vi.fn(async () => ({ ...run, status: 'cancelling' as const })),
    },
    validate: vi.fn(async () => ({ targets, environment })),
  }
}

it('validates targets before starting an asynchronous run', async () => {
  const deps = dependencies()
  const service = new AcceptanceService(deps.repository, deps.engine, deps.validate)

  await expect(
    service.start({ profile: 'quick', rounds: 1, targets }, 'request-1'),
  ).resolves.toEqual(run)
  expect(deps.validate).toHaveBeenCalledWith(targets, 'request-1')
  expect(deps.engine.start).toHaveBeenCalledWith({
    profile: 'quick',
    rounds: 1,
    targets,
    environment,
  })
})

it('rejects quick profiles with a non-canonical rounds value', async () => {
  const deps = dependencies()
  const service = new AcceptanceService(deps.repository, deps.engine, deps.validate)

  await expect(
    service.start({ profile: 'quick', rounds: 2, targets }, 'request-2'),
  ).rejects.toMatchObject({ code: 'InvalidParams' })
  expect(deps.validate).not.toHaveBeenCalled()
  expect(deps.engine.start).not.toHaveBeenCalled()
})

it('returns structured status, report history and cancellation through one service', async () => {
  const deps = dependencies()
  const service = new AcceptanceService(deps.repository, deps.engine, deps.validate)

  await expect(service.status(4)).resolves.toEqual({ run, cases: [] })
  await expect(service.getReport(4)).resolves.toMatchObject({
    run,
    cases: [],
    markdown: expect.stringContaining('Runtime suite 验收报告 #4'),
  })
  await expect(service.listRuns(10, { createdAt: 11, id: 5 })).resolves.toEqual({ items: [run] })
  await expect(service.cancel(4)).resolves.toMatchObject({ status: 'cancelling' })
  expect(deps.repository.listRuns).toHaveBeenCalledWith(10, { createdAt: 11, id: 5 })
})

it('does not fabricate a status or report for an unknown run', async () => {
  const deps = dependencies()
  deps.repository.getReportSnapshot.mockResolvedValue(null)
  const service = new AcceptanceService(deps.repository, deps.engine, deps.validate)

  await expect(service.status(99)).rejects.toMatchObject({ code: 'ObjectNotFound' })
  await expect(service.getReport(99)).rejects.toMatchObject({ code: 'ObjectNotFound' })
})
