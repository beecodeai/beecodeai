import { pathToFileURL } from 'node:url'
import { isCanonicalBuildId } from './build-id-format.js'

export function validateContainerHealth(value: unknown, expectedBuildId: string): boolean {
  if (!isCanonicalBuildId(expectedBuildId) || typeof value !== 'object' || value === null)
    return false
  const body = value as Record<string, unknown>
  if (Object.keys(body).sort().join(',') !== 'buildId,initialized,ready,search,service')
    return false
  const search = body.search
  if (!search || typeof search !== 'object') return false
  const searchBody = search as Record<string, unknown>
  if (Object.keys(searchBody).sort().join(',') !== 'oldestPendingAt,pendingDocuments,state')
    return false
  return (
    body.service === 'beecodeai-server' &&
    body.ready === true &&
    typeof body.initialized === 'boolean' &&
    body.buildId === expectedBuildId &&
    isCanonicalBuildId(body.buildId) &&
    ['normal', 'degraded', 'rebuilding', 'unavailable'].includes(String(searchBody.state)) &&
    Number.isInteger(searchBody.pendingDocuments) &&
    Number(searchBody.pendingDocuments) >= 0 &&
    (searchBody.oldestPendingAt === null || Number.isInteger(searchBody.oldestPendingAt))
  )
}

async function main(): Promise<void> {
  const buildId = process.env.BEECODEAI_BUILD_ID ?? ''
  const port = process.env.BEECODEAI_SERVER_PORT ?? '9630'
  const response = await fetch(`http://127.0.0.1:${port}/api/server/health`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(3000),
  })
  if (!response.ok || !validateContainerHealth(await response.json(), buildId)) process.exit(1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => process.exit(1))
}
