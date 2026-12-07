import { describe, expect, it } from 'vitest'
import { validateContainerHealth } from '../../src/container-healthcheck.js'

const buildId = '20260816190230-0123456789ab'

/**
 * 容器健康只看「Server 进程还在不在、是不是这个构建」，不查数据库：
 * 数据库慢/挂时把容器判成 unhealthy 会被编排器重启，那是数据库的问题，不是容器的问题。
 */
describe('container health response (liveness)', () => {
  it('accepts the build identity and ignores runtime state', () => {
    expect(validateContainerHealth({ service: 'beecodeai-server', buildId }, buildId)).toBe(true)
    expect(
      validateContainerHealth(
        {
          service: 'beecodeai-server',
          buildId,
          state: 'database_unavailable',
          ready: false,
          initialized: null,
          database: { connected: false, latencyMs: null },
          extra: true,
        },
        buildId,
      ),
    ).toBe(true)
  })

  it.each([
    [{ service: 'wrong', buildId }, buildId],
    [{ service: 'beecodeai-server' }, buildId],
    [{ service: 'beecodeai-server', buildId: 'invalid' }, buildId],
    [{ service: 'beecodeai-server', buildId }, '20260816190231-bbbbbbbbbbbb'],
    [{ service: 'beecodeai-server', buildId }, 'not-a-build-id'],
    [null, buildId],
    ['beecodeai-server', buildId],
    [{ service: 'beecodeai-server', buildId: 123 }, buildId],
  ])('rejects a mismatched identity', (response, expectedBuildId) => {
    expect(validateContainerHealth(response, expectedBuildId)).toBe(false)
  })
})
