import type { AcceptanceFixtureService } from '../../src/acceptance-fixture-service.js'

export function createCaseFixture(
  service: AcceptanceFixtureService,
  runId: number,
  caseId: number,
) {
  return service.createCaseFixture({ runId, caseId, now: 20 })
}

export function cleanupFixtureInput(
  runId: number,
  fixture: { taskId: number; sessionId: number },
  requestId: string,
  now: number,
) {
  return { runId, ...fixture, requestId, now }
}
