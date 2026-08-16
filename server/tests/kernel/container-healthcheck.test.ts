import { describe, expect, it } from 'vitest'
import { validateContainerHealth } from '../../src/container-healthcheck.js'

const buildId = '20260816190230-0123456789ab'

describe('container health response', () => {
  it('accepts the exact ready Server identity built into the image', () => {
    expect(
      validateContainerHealth({ service: 'beecodeai-server', ready: true, buildId }, buildId),
    ).toBe(true)
  })

  it.each([
    [{ service: 'beecodeai-server', ready: false, buildId }, buildId],
    [{ service: 'beecodeai-server', ready: true }, buildId],
    [{ service: 'beecodeai-server', ready: true, buildId: 'invalid' }, buildId],
    [{ service: 'beecodeai-server', ready: true, buildId, extra: true }, buildId],
    [{ service: 'wrong', ready: true, buildId }, buildId],
    [{ service: 'beecodeai-server', ready: true, buildId }, '20260816190231-bbbbbbbbbbbb'],
  ])('rejects an unhealthy or mismatched response', (response, expectedBuildId) => {
    expect(validateContainerHealth(response, expectedBuildId)).toBe(false)
  })
})
