/**
 * handlers/credential.ts 文件型凭证测试
 *
 * 覆盖：list 摘要、get 完整、create/update 校验（env_text 上限、重复名、base64 非法、
 * 文件数上限）、返回不含 secret 内容、delete 行为。
 * 使用纯 fixture，不包含真实 secret。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/db/credentials.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/credentials.js')>()
  return {
    ...actual,
    listCredentials: vi.fn(),
    getCredential: vi.fn(),
    createCredential: vi.fn(),
    updateCredential: vi.fn(),
    deleteCredential: vi.fn(),
    listCredentialFiles: vi.fn(),
    listCredentialFileMeta: vi.fn(),
  }
})

vi.mock('../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({})),
}))

import type { CredentialFileMeta, CredentialFileRow, CredentialRow } from '../../src/db/credentials'
import {
  createCredential,
  deleteCredential,
  getCredential,
  listCredentialFileMeta,
  listCredentialFiles,
  listCredentials,
  updateCredential,
} from '../../src/db/credentials'
import {
  handleCredentialCreate,
  handleCredentialDelete,
  handleCredentialGet,
  handleCredentialList,
  handleCredentialUpdate,
} from '../../src/handlers/credential'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(): HandlerCtx {
  return {
    registry: {} as SessionRegistry,
    requestId: 'test-request-id',
  }
}

function makeCredential(overrides: Partial<CredentialRow> = {}): CredentialRow {
  return {
    id: 'c1',
    name: '凭证',
    description: '',
    instructions: '',
    env_text: 'API_TOKEN=abc',
    created_at: 1,
    updated_at: 2,
    ...overrides,
  }
}

function makeFileMeta(overrides: Partial<CredentialFileMeta> = {}): CredentialFileMeta {
  return {
    id: 1,
    credential_id: 'c1',
    name: 'sa.json',
    content_encoding: 'utf8',
    size_bytes: 7,
    created_at: 1,
    updated_at: 2,
    ...overrides,
  }
}

function makeFileRow(overrides: Partial<CredentialFileRow> = {}): CredentialFileRow {
  return {
    id: 1,
    credential_id: 'c1',
    name: 'sa.json',
    content: '{"a":1}',
    content_encoding: 'utf8',
    size_bytes: 7,
    created_at: 1,
    updated_at: 2,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('handleCredentialList', () => {
  it('返回摘要，不含 env_text 与文件 content', async () => {
    vi.mocked(listCredentials).mockReturnValue([makeCredential()])
    vi.mocked(listCredentialFileMeta).mockReturnValue([makeFileMeta()])

    const r = (await handleCredentialList(makeCtx(), {})) as Array<
      Record<string, unknown> & { files: Array<Record<string, unknown>> }
    >
    expect(r).toHaveLength(1)
    expect(r[0]).not.toHaveProperty('env_text')
    expect(r[0].env_configured).toBe(true)
    expect(r[0].files).toHaveLength(1)
    expect(r[0].files[0]).not.toHaveProperty('content')
    expect(r[0].files[0]).toEqual({
      id: 1,
      name: 'sa.json',
      content_encoding: 'utf8',
      size_bytes: 7,
      created_at: 1,
      updated_at: 2,
    })
  })

  it('env_text 为空时 env_configured 为 false', async () => {
    vi.mocked(listCredentials).mockReturnValue([makeCredential({ env_text: '' })])
    vi.mocked(listCredentialFileMeta).mockReturnValue([])
    const r = (await handleCredentialList(makeCtx(), {})) as Array<{
      env_configured: boolean
    }>
    expect(r[0].env_configured).toBe(false)
  })
})

describe('handleCredentialGet', () => {
  it('返回完整内容：env_text 与文件 content', async () => {
    vi.mocked(getCredential).mockReturnValue(makeCredential())
    vi.mocked(listCredentialFiles).mockReturnValue([makeFileRow()])

    const r = (await handleCredentialGet(makeCtx(), { id: 'c1' })) as Record<string, unknown>
    expect(r.env_text).toBe('API_TOKEN=abc')
    expect(r.files).toHaveLength(1)
    expect((r.files as Array<Record<string, unknown>>)[0]).toEqual({
      id: 1,
      name: 'sa.json',
      content: '{"a":1}',
      content_encoding: 'utf8',
      size_bytes: 7,
      created_at: 1,
      updated_at: 2,
    })
  })

  it('Credential 不存在抛 CredentialNotFound', async () => {
    vi.mocked(getCredential).mockReturnValue(undefined)
    await expect(handleCredentialGet(makeCtx(), { id: 'nope' })).rejects.toMatchObject({
      code: 'CredentialNotFound',
    })
  })
})

describe('handleCredentialCreate', () => {
  it('env_text 超过 100 KiB 拒绝', async () => {
    const big = 'A='.concat('x'.repeat(100 * 1024))
    await expect(
      handleCredentialCreate(makeCtx(), {
        id: 'c',
        name: 'n',
        env_text: big,
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
    expect(vi.mocked(createCredential)).not.toHaveBeenCalled()
  })

  it('files 重复文件名拒绝', async () => {
    await expect(
      handleCredentialCreate(makeCtx(), {
        id: 'c',
        files: [
          { name: 'a.txt', content: '1', content_encoding: 'utf8' },
          { name: 'a.txt', content: '2', content_encoding: 'utf8' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('files 非法 base64 拒绝', async () => {
    await expect(
      handleCredentialCreate(makeCtx(), {
        id: 'c',
        files: [{ name: 'b.bin', content: 'MII K', content_encoding: 'base64' }],
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('files 数量超过 32 拒绝', async () => {
    const files = Array.from({ length: 33 }, (_, i) => ({
      name: `f${i}.txt`,
      content: 'x',
      content_encoding: 'utf8' as const,
    }))
    await expect(handleCredentialCreate(makeCtx(), { id: 'c', files })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('文件名非法拒绝', async () => {
    await expect(
      handleCredentialCreate(makeCtx(), {
        id: 'c',
        files: [{ name: '../escape', content: 'x', content_encoding: 'utf8' }],
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('成功创建返回摘要并传递 sizeBytes', async () => {
    vi.mocked(createCredential).mockReturnValue(makeCredential({ id: 'new-cred' }))
    vi.mocked(listCredentialFileMeta).mockReturnValue([makeFileMeta({ id: 5 })])

    const r = (await handleCredentialCreate(makeCtx(), {
      id: 'new-cred',
      name: '新凭证',
      files: [{ name: 'sa.json', content: '{"a":1}', content_encoding: 'utf8' }],
    })) as Record<string, unknown>

    expect(r).not.toHaveProperty('env_text')
    expect(vi.mocked(createCredential)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: 'new-cred',
        files: [{ name: 'sa.json', content: '{"a":1}', contentEncoding: 'utf8', sizeBytes: 7 }],
      }),
    )
  })

  it('files 为空数组时按无文件处理', async () => {
    vi.mocked(createCredential).mockReturnValue(makeCredential({ id: 'empty-files' }))
    vi.mocked(listCredentialFileMeta).mockReturnValue([])
    await handleCredentialCreate(makeCtx(), { id: 'empty-files', files: [] })
    expect(vi.mocked(createCredential)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ files: [] }),
    )
  })
})

describe('handleCredentialUpdate', () => {
  it('files 快照传给 updateCredential（sizeBytes 由服务端计算）', async () => {
    vi.mocked(updateCredential).mockReturnValue(makeCredential())
    vi.mocked(listCredentialFileMeta).mockReturnValue([])

    const r = (await handleCredentialUpdate(makeCtx(), {
      id: 'c1',
      files: [
        {
          name: 'bin.dat',
          content: Buffer.from([1, 2, 3]).toString('base64'),
          content_encoding: 'base64',
        },
      ],
    })) as Record<string, unknown>

    expect(r).not.toHaveProperty('env_text')
    expect(vi.mocked(updateCredential)).toHaveBeenCalledWith(
      expect.anything(),
      'c1',
      expect.objectContaining({
        files: [
          {
            name: 'bin.dat',
            content: Buffer.from([1, 2, 3]).toString('base64'),
            contentEncoding: 'base64',
            sizeBytes: 3,
          },
        ],
      }),
    )
  })

  it('env_text 空字符串表示清空', async () => {
    vi.mocked(updateCredential).mockReturnValue(makeCredential({ env_text: '' }))
    vi.mocked(listCredentialFileMeta).mockReturnValue([])
    await handleCredentialUpdate(makeCtx(), { id: 'c1', env_text: '' })
    expect(vi.mocked(updateCredential)).toHaveBeenCalledWith(
      expect.anything(),
      'c1',
      expect.objectContaining({ env_text: '' }),
    )
  })

  it('Credential 不存在抛 CredentialNotFound', async () => {
    vi.mocked(updateCredential).mockReturnValue(undefined)
    await expect(
      handleCredentialUpdate(makeCtx(), { id: 'nope', name: 'x' }),
    ).rejects.toMatchObject({ code: 'CredentialNotFound' })
  })

  it('超限 env_text 拒绝', async () => {
    const big = 'x'.repeat(100 * 1024 + 1)
    await expect(
      handleCredentialUpdate(makeCtx(), { id: 'c1', env_text: big }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })
})

describe('handleCredentialDelete', () => {
  it('删除返回 ack', async () => {
    vi.mocked(deleteCredential).mockReturnValue(true)
    const r = await handleCredentialDelete(makeCtx(), { id: 'c1' })
    expect(r).toEqual({ deleted: true })
  })

  it('不存在抛 CredentialNotFound', async () => {
    vi.mocked(deleteCredential).mockReturnValue(false)
    await expect(handleCredentialDelete(makeCtx(), { id: 'nope' })).rejects.toMatchObject({
      code: 'CredentialNotFound',
    })
  })
})
