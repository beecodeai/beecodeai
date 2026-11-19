import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

describe('credential default output 安全边界', () => {
  it('credential get 只展示元数据，不含 envText 与文件 content', async () => {
    const { result } = await runWithJsonResponse(['credential', 'get', '--id', '46'], {
      id: 46,
      name: 'qa',
      description: '',
      instructions: '',
      repoId: 47,
      envConfigured: true,
      envText: 'ENV_SECRET_ABC=1\n',
      files: [
        {
          id: 19,
          name: 'x.env',
          content: 'FILE_SECRET_XYZ=2\n',
          contentEncoding: 'utf8',
          sizeBytes: 18,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      createdAt: 1,
      updatedAt: 2,
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('x.env')
    expect(result.stdout).toContain('sizeBytes')
    expect(result.stdout).not.toContain('ENV_SECRET_ABC')
    expect(result.stdout).not.toContain('FILE_SECRET_XYZ')
  })

  it('credential update 只有 --clear-env 才发 null 清空', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['credential', 'update', '--id', '46', '--clear-env'],
      { id: 46, name: 'qa', envConfigured: false },
    )
    expect(result.exitCode).toBe(0)
    expect(requests.at(-1)?.body).toEqual({ id: 46, envText: null })
  })

  it('credential update --env-text 空串报错并提示 --clear-env，不发请求', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['credential', 'update', '--id', '46', '--env-text', ''],
      { id: 46 },
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('--clear-env')
    expect(requests).toHaveLength(0)
  })

  it('credential update 空 env 文件报错并提示 --clear-env', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'beecodeai-cli-'))
    try {
      const emptyEnv = join(dir, 'empty.env')
      writeFileSync(emptyEnv, '')
      const { result } = await runWithJsonResponse(
        ['credential', 'update', '--id', '46', '--env-file', emptyEnv],
        { id: 46 },
      )
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('--clear-env')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('credential use 的 hint 同时输出到 TOON 和 --json', async () => {
    const response = {
      envPath: '/data/credentials/4/env',
      files: [{ name: 'k.json', path: '/data/credentials/4/k.json' }],
    }
    const toon = await runWithJsonResponse(['credential', 'use', '--id', '4'], response)
    const json = await runWithJsonResponse(['--json', 'credential', 'use', '--id', '4'], response)

    expect(toon.result.exitCode).toBe(0)
    expect(json.result.exitCode).toBe(0)
    const view = decode(toon.result.stdout.trim())
    expect(view).toEqual(JSON.parse(json.result.stdout))
    expect(view).toMatchObject({
      ...response,
      hint: '直接读取上面的 env 文件/文件路径；已取用且未更新时无需重复执行；凭证更新后再执行一次即可。',
    })
  })

  it('credential authorize 映射 task/authorizeCredential', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['credential', 'authorize', '--task-id', '42', '--id', '65'],
      { taskId: 42, credentialId: 65, authorized: true },
    )
    expect(result.exitCode).toBe(0)
    expect(requests.at(-1)?.request.url).toBe(
      'https://server.example.test/control/api/task/authorizeCredential',
    )
    expect(requests.at(-1)?.body).toEqual({ taskId: 42, credentialId: 65 })
    expect(decode(result.stdout.trim())).toEqual({
      taskId: 42,
      credentialId: 65,
      authorized: true,
    })
  })

  it('credential revoke 映射 task/revokeCredential', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['credential', 'revoke', '--task-id', '42', '--id', '65'],
      { taskId: 42, credentialId: 65, revoked: true },
    )
    expect(result.exitCode).toBe(0)
    expect(requests.at(-1)?.request.url).toBe(
      'https://server.example.test/control/api/task/revokeCredential',
    )
    expect(requests.at(-1)?.body).toEqual({ taskId: 42, credentialId: 65 })
    expect(decode(result.stdout.trim())).toEqual({
      taskId: 42,
      credentialId: 65,
      revoked: true,
    })
  })

  it('credential list 用 envConfigured，且即使响应带 envText 也不输出', async () => {
    const { result } = await runWithJsonResponse(['credential', 'list'], {
      items: [
        {
          id: 48,
          name: 'a',
          repoId: 29,
          autoMaterialize: false,
          envConfigured: true,
          envText: 'ENV_SECRET_ABC=1',
        },
      ],
    })

    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as { items: Array<Record<string, unknown>> }
    expect(decoded.items[0]?.envConfigured).toBe(true)
    expect(result.stdout).not.toContain('ENV_SECRET_ABC')
  })
})
