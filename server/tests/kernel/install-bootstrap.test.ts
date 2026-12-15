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
          storedFile: 'beecodeai-linux-x64',
          storedSize: 1,
          storedSha256: 'a'.repeat(64),
        },
        {
          kind: 'desktop',
          platform: 'linux',
          arch: 'x64',
          file: 'beecodeai-desktop-linux-x64',
          format: 'binary',
          sha256: 'b'.repeat(64),
          size: 1,
          storedFile: 'beecodeai-desktop-linux-x64',
          storedSize: 1,
          storedSha256: 'b'.repeat(64),
        },
        {
          kind: 'setup',
          platform: 'windows',
          arch: 'x64',
          file: 'beecodeai-setup-windows-x64.exe',
          format: 'exe',
          sha256: 'c'.repeat(64),
          size: 1,
          storedFile: 'beecodeai-setup-windows-x64.exe',
          storedSize: 1,
          storedSha256: 'c'.repeat(64),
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

/** 找出紧贴非 ASCII 字符的未加花括号变量。 */
function unbracedVarsBeforeNonAscii(text: string): string[] {
  const found: string[] = []
  for (const [index, line] of text.split('\n').entries()) {
    for (const match of line.matchAll(/\$[A-Za-z_][A-Za-z0-9_]*/g)) {
      const next = line[(match.index ?? 0) + match[0].length]
      if (next && next.charCodeAt(0) > 0x7f) found.push(`${index + 1}: ${match[0]}`)
    }
  }
  return found
}

it('braces shell variables that are followed by non-ASCII text', async () => {
  // macOS 自带 bash 3.2 在 UTF-8 locale 下会把 `$VAR` 后中文字符的首字节并进变量名，
  // set -u 下直接 unbound 退出（task 44645）。Linux 的 bash 4/5 不触发，只能靠断言兜住。
  const response = await getWithHost('/install.sh', 'localhost:9630')
  expect(response.status).toBe(200)
  expect(unbracedVarsBeforeNonAscii(response.body)).toEqual([])
})

it('keeps the request origin in the bootstrap script when it is reachable elsewhere', async () => {
  const response = await getWithHost('/install.sh', '203.0.113.9:9630')
  expect(response.status).toBe(200)
  expect(response.body).toContain("SERVER='http://203.0.113.9:9630'")
  expect(response.body).not.toContain(internalUrl)
})

it('bounds artifact downloads with connect and speed limits', async () => {
  const response = await getWithHost('/install.sh', 'localhost:9630')
  expect(response.status).toBe(200)
  const matches =
    response.body.match(/curl -fsSL --connect-timeout 15 --speed-limit 1024 --speed-time 60/g) ?? []
  expect(matches.length).toBe(2)
})
