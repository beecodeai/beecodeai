import { describe, expect, it } from 'vitest'
import { validateContainerHealth } from '../../src/container-healthcheck.js'

const buildId = '20260816190230-0123456789ab'
const search = { state: 'unavailable', pendingDocuments: 0, oldestPendingAt: null }

describe('container health response', () => {
  it('accepts the exact ready Server identity built into the image', () => {
    for (const initialized of [false, true]) {
      expect(
        validateContainerHealth(
          { service: 'beecodeai-server', ready: true, initialized, buildId, search },
          buildId,
        ),
      ).toBe(true)
    }
  })

  it('accepts additive fields in the body and the search object', () => {
    expect(
      validateContainerHealth(
        {
          service: 'beecodeai-server',
          ready: true,
          initialized: true,
          buildId,
          search: { ...search, futureField: 1 },
          deployment: 'v7',
          extra: true,
        },
        buildId,
      ),
    ).toBe(true)
  })

  it.each([
    [{ service: 'beecodeai-server', ready: false, initialized: false, buildId, search }, buildId],
    [{ service: 'beecodeai-server', ready: true, initialized: false, search }, buildId],
    [
      { service: 'beecodeai-server', ready: true, initialized: false, buildId: 'invalid', search },
      buildId,
    ],
    [{ service: 'wrong', ready: true, initialized: false, buildId, search }, buildId],
    [{ service: 'beecodeai-server', ready: true, initialized: false, buildId }, buildId],
    [{ service: 'beecodeai-server', ready: true, buildId, search }, buildId],
    [{ service: 'beecodeai-server', ready: true, initialized: null, buildId, search }, buildId],
    [{ service: 'beecodeai-server', ready: true, initialized: 'false', buildId, search }, buildId],
    [{ service: 'beecodeai-server', ready: true, initialized: 0, buildId, search }, buildId],
    [
      { service: 'beecodeai-server', ready: true, initialized: false, buildId, search },
      '20260816190231-bbbbbbbbbbbb',
    ],
  ])('rejects an unhealthy or mismatched response', (response, expectedBuildId) => {
    expect(validateContainerHealth(response, expectedBuildId)).toBe(false)
  })
})
