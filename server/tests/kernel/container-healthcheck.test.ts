import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { validateContainerHealth } from '../../src/container-healthcheck.js'

const execFileAsync = promisify(execFile)
const scriptPath = fileURLToPath(new URL('../../src/container-healthcheck.ts', import.meta.url))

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

/**
 * 脚本本身的行为：容器 HEALTHCHECK 跑的就是这个文件（镜像里是 dist/bin/container-healthcheck.js）。
 * 它必须请求 GET /api/server/liveness（不查库、不带 body），而不是旧的 health + probe。
 */
describe('container healthcheck script', () => {
  async function runAgainstStub(stubBuildId: string, expectedBuildId: string) {
    const requests: Array<{ method?: string; url?: string; body: string }> = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, body })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ service: 'beecodeai-server', buildId: stubBuildId }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing address')
    try {
      await execFileAsync(process.execPath, [scriptPath], {
        env: {
          ...process.env,
          BEECODEAI_BUILD_ID: expectedBuildId,
          BEECODEAI_SERVER_PORT: String(address.port),
        },
      })
      return { code: 0, requests }
    } catch (error) {
      return { code: (error as { code?: number }).code ?? null, requests }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  it('probes GET /api/server/liveness without a body', async () => {
    const { code, requests } = await runAgainstStub(buildId, buildId)
    expect(code).toBe(0)
    expect(requests).toEqual([{ method: 'GET', url: '/api/server/liveness', body: '' }])
  })

  it('exits non-zero when the build id does not match', async () => {
    const { code } = await runAgainstStub('20260816190231-bbbbbbbbbbbb', buildId)
    expect(code).toBe(1)
  })
})
