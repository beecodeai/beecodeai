import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  antigravityModelCacheKey,
  clearAntigravityModelCache,
  readAntigravityModelCache,
  writeAntigravityModelCache,
} from '../../../src/runtime/antigravity/model-cache'
import type { BuiltinModels } from '../../../src/schemas/wire-outbound/runtime'

const runAntigravityCommandMock = vi.hoisted(() => vi.fn())

vi.mock('../../../src/runtime/antigravity/cli', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/runtime/antigravity/cli')>()
  return {
    ...actual,
    resolveAntigravityCliContext: async () => ({
      env: { PATH: process.env.PATH ?? '' },
      executable: process.env.FAKE_AGY_PATH as string,
    }),
    runAntigravityCommand: runAntigravityCommandMock,
  }
})

const { AntigravityAuthManager } = await import('../../../src/runtime/antigravity/auth')

let root: string
let scriptPath: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'antigravity-auth-test-'))
  scriptPath = join(root, 'agy')
  await writeFile(
    scriptPath,
    [
      '#!/usr/bin/env node',
      'const args = process.argv.slice(2)',
      "if (args[0] === 'login' && args[1] === '--no-browser') {",
      "  process.stdout.write('Open this URL:\\nhttps://accounts.google.com/o/oauth2/v2/auth?client_id=test\\nPaste the authorization code: ')",
      "  process.stdin.setEncoding('utf8')",
      "  process.stdin.once('data', (data) => {",
      '    const code = String(data).trim()',
      "    if (code === 'good-code') { process.stdout.write('Signed in\\n'); process.exit(0) }",
      "    process.stderr.write('Invalid authorization code\\n'); process.exit(1)",
      '  })',
      '}',
    ].join('\n'),
    { mode: 0o755 },
  )
  await chmod(scriptPath, 0o755)
  process.env.FAKE_AGY_PATH = scriptPath
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('AntigravityAuthManager', () => {
  it('starts login, prints the Google URL, and succeeds after submitCode', async () => {
    const manager = new AntigravityAuthManager()
    const attemptId = '11111111-1111-4111-8111-111111111111'
    const started = await manager.start(attemptId)
    expect(started.attemptId).toBe(attemptId)
    expect(started.url).toMatch(/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth/u)
    expect(started.expiresAt).toBeGreaterThan(Date.now())
    expect(await manager.submitCode(attemptId, ' good-code ')).toEqual({ status: 'succeeded' })
    expect(manager.cancel(attemptId)).toBe(false)
  })

  it('returns a readable failure for an invalid code and allows a new attempt', async () => {
    const manager = new AntigravityAuthManager()
    const first = '22222222-2222-4222-8222-222222222222'
    await manager.start(first)
    const failed = await manager.submitCode(first, 'bad-code')
    expect(failed.status).toBe('failed')
    expect(failed.error).toBe('授权码无效或已过期，请重试')
    expect(failed.errorDetail).toBe('Invalid authorization code')
    const second = '33333333-3333-4333-8333-333333333333'
    const started = await manager.start(second)
    expect(started.attemptId).toBe(second)
    expect(await manager.submitCode(second, 'good-code')).toEqual({ status: 'succeeded' })
  })

  it('cancels an active login process and reports cancelled afterwards', async () => {
    const manager = new AntigravityAuthManager()
    const attemptId = '44444444-4444-4444-8444-444444444444'
    await manager.start(attemptId)
    expect(manager.cancel(attemptId)).toBe(true)
    expect(await manager.submitCode(attemptId, 'good-code')).toEqual({ status: 'cancelled' })
  })

  it('clears the Antigravity model catalog cache on login success and logout', async () => {
    const cachedModels: BuiltinModels = {
      supported: true,
      loggedIn: true,
      status: 'ok',
      account: null,
      items: [{ value: '', displayName: '默认模型', description: '' }],
      emptyMessage: '',
    }
    const key = antigravityModelCacheKey(process.env.FAKE_AGY_PATH as string, 'a@b.c')
    const manager = new AntigravityAuthManager()
    writeAntigravityModelCache(key, cachedModels, 1)
    const attemptId = '55555555-5555-4555-8555-555555555555'
    await manager.start(attemptId)
    expect(await manager.submitCode(attemptId, 'good-code')).toEqual({ status: 'succeeded' })
    expect(readAntigravityModelCache(key, 1)).toBeUndefined()

    writeAntigravityModelCache(key, cachedModels, 1)
    runAntigravityCommandMock.mockResolvedValueOnce({
      exitCode: 0,
      signal: null,
      stdout: 'Signed out',
      stderr: '',
      timedOut: false,
    })
    expect(await manager.logout()).toBe(true)
    expect(readAntigravityModelCache(key, 1)).toBeUndefined()
    clearAntigravityModelCache()
  })

  it('treats already signed-out logout as success and real logout failures as false', async () => {
    const manager = new AntigravityAuthManager()
    runAntigravityCommandMock.mockResolvedValueOnce({
      exitCode: 1,
      signal: null,
      stdout: '',
      stderr: 'Error: not signed in; run agy login',
      timedOut: false,
    })
    expect(await manager.logout()).toBe(true)
    runAntigravityCommandMock.mockResolvedValueOnce({
      exitCode: 2,
      signal: null,
      stdout: '',
      stderr: 'keyring unavailable',
      timedOut: false,
    })
    expect(await manager.logout()).toBe(false)
  })
})
