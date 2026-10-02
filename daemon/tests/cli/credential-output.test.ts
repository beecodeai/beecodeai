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

  it('credential reveal 显式展示 envText，但仍不展示文件 content', async () => {
    const { result } = await runWithJsonResponse(['credential', 'reveal', '--id', '46'], {
      id: 46,
      envText: 'ENV_SECRET_ABC=1\n',
      files: [{ name: 'x.env', content: 'FILE_SECRET_XYZ=2\n', contentEncoding: 'utf8' }],
      updatedAt: 2,
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('ENV_SECRET_ABC')
    expect(result.stdout).toContain('x.env')
    expect(result.stdout).not.toContain('FILE_SECRET_XYZ')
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
