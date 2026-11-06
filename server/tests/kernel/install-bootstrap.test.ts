import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { get as httpGet } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { BeeCodeAIServer } from '../../src/server.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const root = mkdtempSync(join(tmpdir(), 'beecodeai-install-bootstrap-'))
const artifactsRoot = join(root, 'artifacts')
const buildId = '20260917120000-0123456789ab'
const deployment = 'v7'
const internalUrl = 'http://server.tailnet.test:9630'
const publicUrl = 'https://center.example.test'

let server: BeeCodeAIServer
let base = ''
let target: TestDatabase

/** fetch 不允许覆盖 Host 头；用 node:http 模拟"管理员用的访问地址"。 */
function getWithHost(path: string, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpGet(
      { host: '127.0.0.1', port: new URL(base).port, path, headers: { host } },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(chunk as Buffer))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', reject)
  })
}

beforeAll(async () => {
  target = await createTestDatabase('install_bootstrap')
  mkdirSync(join(artifactsRoot, buildId), { recursive: true })
  writeFileSync(
    join(artifactsRoot, buildId, 'metadata.json'),
    `${JSON.stringify({
      schemaVersion: 2,
      buildId,
      gitSha: '0'.repeat(40),
      createdAt: 1789000000000,
      files: [
        {
          kind: 'daemon',
          platform: 'linux',
          arch: 'x64',
          file: 'beecodeai-linux-x64',
          format: 'binary',
          sha256: 'a'.repeat(64),
          size: 1,
        },
        {
          kind: 'desktop',
          platform: 'linux',
          arch: 'x64',
          file: 'beecodeai-desktop-linux-x64',
          format: 'binary',
          sha256: 'b'.repeat(64),
          size: 1,
        },
        {
          kind: 'setup',
          platform: 'windows',
          arch: 'x64',
          file: 'beecodeai-setup-windows-x64.exe',
          format: 'exe',
          sha256: 'c'.repeat(64),
          size: 1,
        },
      ],
    })}\n`,
  )
  vi.stubEnv('BEECODEAI_SERVER_PUBLIC_URL', publicUrl)
  vi.stubEnv('BEECODEAI_SERVER_INTERNAL_URL', internalUrl)
  vi.stubEnv('BEECODEAI_SERVER_DEPLOYMENT', deployment)
  server = new BeeCodeAIServer({
    databaseUrl: target.appUrl,
    attachmentDir: join(root, 'attachments'),
    artifactsDir: artifactsRoot,
    host: '127.0.0.1',
    port: 0,
  })
  const address = await server.start()
  base = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  vi.unstubAllEnvs()
  try {
    await server?.stop()
  } finally {
    try {
      await target?.drop()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

it('writes the configured daemon address into the bootstrap script for local access', async () => {
  for (const path of ['/install.sh', '/install.ps1']) {
    const response = await getWithHost(path, 'localhost:9630')
    expect(response.status, path).toBe(200)
    expect(response.body, path).toContain(internalUrl)
    expect(response.body, path).not.toContain('localhost')
  }
})

it('keeps the request origin in the bootstrap script when it is reachable elsewhere', async () => {
  const response = await getWithHost('/install.sh', '203.0.113.9:9630')
  expect(response.status).toBe(200)
  expect(response.body).toContain("SERVER='http://203.0.113.9:9630'")
  expect(response.body).not.toContain(internalUrl)
})
