/**
 * useCredentialFiles hook 测试
 *
 * 覆盖：get 元数据加载（无正文，占位只读）、reveal 正文加载、提交快照过滤删除项并归一化 base64、保存前校验。
 */
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { CredentialDetail } from '../../../../src/lib/sdk/modules/credential'
import { useCredentialFiles } from '../../../../src/pages/credentials/use-credential-files'

function metadataDetail(files: CredentialDetail['files']): CredentialDetail {
  return {
    id: 1,
    name: 'n',
    description: '',
    instructions: '',
    envConfigured: true,
    scope: 'team',
    teamId: 1,
    teamName: '团队',
    ownerUserId: null,
    ownerName: null,
    taskId: null,
    taskTitle: null,
    autoMaterialize: false,
    taskCount: 0,
    canManage: true,
    canReveal: true,
    canDelete: true,
    frozen: false,
    deleted: false,
    files,
    createdAt: 0,
    updatedAt: 0,
  }
}

describe('useCredentialFiles', () => {
  it('缺少 crypto.randomUUID 时仍能加载已有文件', () => {
    const nativeCrypto = globalThis.crypto
    vi.stubGlobal('crypto', { getRandomValues: nativeCrypto.getRandomValues.bind(nativeCrypto) })
    const { result } = renderHook(() => useCredentialFiles())

    try {
      act(() => {
        result.current.loadFromMetadata(
          metadataDetail([
            {
              id: 1,
              name: 'config.json',
              contentEncoding: 'utf8',
              sizeBytes: 2,
              createdAt: 0,
              updatedAt: 0,
            },
          ]),
        )
      })

      expect(result.current.files[0]?.key).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('初始文件为空', () => {
    const { result } = renderHook(() => useCredentialFiles())
    expect(result.current.files).toEqual([])
  })

  it('loadFromMetadata 只加载元数据（contentLoaded=false，不视为新增）', () => {
    const { result } = renderHook(() => useCredentialFiles())
    act(() => {
      result.current.loadFromMetadata(
        metadataDetail([
          {
            id: 1,
            name: 'a.json',
            contentEncoding: 'utf8',
            sizeBytes: 2,
            createdAt: 0,
            updatedAt: 0,
          },
        ]),
      )
    })
    expect(result.current.files).toHaveLength(1)
    expect(result.current.files[0]).toMatchObject({
      id: 1,
      name: 'a.json',
      contentEncoding: 'utf8',
      content: '',
      contentLoaded: false,
      revealed: false,
      deleted: false,
      isNew: false,
    })
  })

  it('loadRevealed 加载真实正文（contentLoaded=true）', () => {
    const { result } = renderHook(() => useCredentialFiles())
    act(() => {
      result.current.loadRevealed([
        { id: 1, name: 'a.json', content: '{}', contentEncoding: 'utf8' },
        { id: 2, name: 'b.bin', content: 'AQID', contentEncoding: 'base64' },
      ])
    })
    expect(result.current.files).toHaveLength(2)
    expect(result.current.files[0]).toMatchObject({
      name: 'a.json',
      content: '{}',
      contentLoaded: true,
      isNew: false,
    })
    expect(result.current.toSubmit()).toEqual([
      { name: 'a.json', content: '{}', contentEncoding: 'utf8' },
      { name: 'b.bin', content: 'AQID', contentEncoding: 'base64' },
    ])
  })

  it('toSubmit 过滤"将删除"项并归一化 base64 空白', () => {
    const { result } = renderHook(() => useCredentialFiles())
    act(() => {
      result.current.setFiles([
        {
          key: '1',
          name: 'a.txt',
          contentEncoding: 'utf8',
          content: 'hi',
          contentLoaded: true,
          revealed: true,
          deleted: false,
          isNew: true,
        },
        {
          key: '2',
          name: 'b.bin',
          contentEncoding: 'base64',
          content: 'MII\nK ',
          contentLoaded: true,
          revealed: true,
          deleted: true,
          isNew: true,
        },
      ])
    })
    expect(result.current.toSubmit()).toEqual([
      { name: 'a.txt', content: 'hi', contentEncoding: 'utf8' },
    ])
  })

  it('validate 拒绝重复文件名', () => {
    const { result } = renderHook(() => useCredentialFiles())
    act(() => {
      result.current.setFiles([
        {
          key: '1',
          name: 'a.txt',
          contentEncoding: 'utf8',
          content: '1',
          contentLoaded: true,
          revealed: true,
          deleted: false,
          isNew: true,
        },
        {
          key: '2',
          name: 'a.txt',
          contentEncoding: 'utf8',
          content: '2',
          contentLoaded: true,
          revealed: true,
          deleted: false,
          isNew: true,
        },
      ])
    })
    expect(result.current.validate()).not.toBeNull()
  })

  it('validate 对合法快照返回 null', () => {
    const { result } = renderHook(() => useCredentialFiles())
    act(() => {
      result.current.setFiles([
        {
          key: '1',
          name: 'a.json',
          contentEncoding: 'utf8',
          content: '{}',
          contentLoaded: true,
          revealed: true,
          deleted: false,
          isNew: true,
        },
      ])
    })
    expect(result.current.validate()).toBeNull()
  })

  it('toSubmitOps 未 reveal/未改动的既有项不进提交', () => {
    const { result } = renderHook(() => useCredentialFiles())
    act(() => {
      result.current.setFiles([
        {
          key: '1',
          id: 1,
          name: 'a.txt',
          originalName: 'a.txt',
          contentEncoding: 'utf8',
          content: 'x',
          originalContent: 'x',
          contentLoaded: true,
          revealed: true,
          deleted: false,
          isNew: false,
        },
        {
          key: '2',
          id: 2,
          name: 'b.txt',
          originalName: 'b.txt',
          contentEncoding: 'utf8',
          content: '',
          originalContent: '',
          contentLoaded: false,
          revealed: false,
          deleted: false,
          isNew: false,
        },
      ])
    })
    expect(result.current.toSubmitOps()).toEqual({ upsertFiles: [], removeFiles: [] })
  })

  it('toSubmitOps 改内容只带 id/content/contentEncoding', () => {
    const { result } = renderHook(() => useCredentialFiles())
    act(() => {
      result.current.setFiles([
        {
          key: '1',
          id: 1,
          name: 'a.txt',
          originalName: 'a.txt',
          contentEncoding: 'utf8',
          content: 'y',
          originalContent: 'x',
          contentLoaded: true,
          revealed: true,
          deleted: false,
          isNew: false,
        },
      ])
    })
    expect(result.current.toSubmitOps()).toEqual({
      upsertFiles: [{ id: 1, content: 'y', contentEncoding: 'utf8' }],
      removeFiles: [],
    })
  })

  it('toSubmitOps 改名只带 id/name，不重传内容', () => {
    const { result } = renderHook(() => useCredentialFiles())
    act(() => {
      result.current.setFiles([
        {
          key: '1',
          id: 1,
          name: 'a-renamed.txt',
          originalName: 'a.txt',
          contentEncoding: 'utf8',
          content: 'x',
          originalContent: 'x',
          contentLoaded: true,
          revealed: true,
          deleted: false,
          isNew: false,
        },
      ])
    })
    expect(result.current.toSubmitOps()).toEqual({
      upsertFiles: [{ id: 1, name: 'a-renamed.txt' }],
      removeFiles: [],
    })
  })

  it('toSubmitOps 新项发完整、标记删除的既有项发 removeFiles', () => {
    const { result } = renderHook(() => useCredentialFiles())
    act(() => {
      result.current.setFiles([
        {
          key: '1',
          name: 'new.txt',
          originalName: 'new.txt',
          contentEncoding: 'utf8',
          content: 'n',
          originalContent: 'n',
          contentLoaded: true,
          revealed: true,
          deleted: false,
          isNew: true,
        },
        {
          key: '2',
          id: 2,
          name: 'b.txt',
          originalName: 'b.txt',
          contentEncoding: 'utf8',
          content: 'b',
          originalContent: 'b',
          contentLoaded: true,
          revealed: true,
          deleted: true,
          isNew: false,
        },
      ])
    })
    expect(result.current.toSubmitOps()).toEqual({
      upsertFiles: [{ name: 'new.txt', content: 'n', contentEncoding: 'utf8' }],
      removeFiles: [{ id: 2 }],
    })
  })
})
