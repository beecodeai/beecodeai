import { pathToFileURL } from 'node:url'
import { isCanonicalBuildId } from './build-id-format.js'

/**
 * 容器健康检查的判据是「Server 进程还在不在、是不是这个构建」，不是「数据库连没连上」。
 * 数据库慢/挂时把容器判成 unhealthy 会被编排器重启，比慢本身更糟——那是数据库的问题，
 * 不是容器的问题。所以走 liveness：不查库，只校验身份字段。
 */
export function validateContainerHealth(value: unknown, expectedBuildId: string): boolean {
  if (!isCanonicalBuildId(expectedBuildId) || typeof value !== 'object' || value === null)
    return false
  const body = value as Record<string, unknown>
  return (
    body.service === 'beecodeai-server' &&
    body.buildId === expectedBuildId &&
    isCanonicalBuildId(body.buildId)
  )
}

async function main(): Promise<void> {
  const buildId = process.env.BEECODEAI_BUILD_ID ?? ''
  const port = process.env.BEECODEAI_SERVER_PORT ?? '9630'
  const response = await fetch(`http://127.0.0.1:${port}/api/server/health`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ probe: 'liveness' }),
    signal: AbortSignal.timeout(3000),
  })
  if (!response.ok || !validateContainerHealth(await response.json(), buildId)) process.exit(1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => process.exit(1))
}
