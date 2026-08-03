/**
 * useCredentialFiles hook 测试
 *
 * 覆盖：加载已有文件（默认折叠）、提交快照过滤删除项并归一化 base64、保存前校验。
 */
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useCredentialFiles } from '../../../../src/pages/credentials/use-credential-files'

describe('useCredentialFiles', () => {
  it('缺少 crypto.randomUUID 时仍能加载已有文件', () => {
    const nativeCrypto = globalThis.crypto
    vi.stubGlobal('crypto', { getRandomValues: nativeCrypto.getRandomValues.bind(nativeCrypto) })
    const { result } = renderHook(() => useCredentialFiles())

    try {
      act(() => {
        result.current.loadFromDetail({
          id: 'c1',
          name: 'n',
          description: '',
          instructions: '',
          env_text: '',
          created_at: '',
          updated_at: '',
          files: [
            {
              id: 1,
              name: 'config.json',
              content_encoding: 'utf8',
              content: '{}',
            },
          ],
        })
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

  it('loadFromDetail 加载已有文件（默认折叠，不视为新增）', () => {
    const { result } = renderHook(() => useCredentialFiles())
    act(() => {
      result.current.loadFromDetail({
        id: 'c1',
        name: 'n',
        description: '',
        instructions: '',
        env_text: '',
        files: [
          {
            id: 1,
            name: 'a.json',
            content_encoding: 'utf8',
            content: '{}',
            size_bytes: 2,
            created_at: 0,
            updated_at: 0,
          },
        ],
        created_at: 0,
        updated_at: 0,
      })
    })
    expect(result.current.files).toHaveLength(1)
    expect(result.current.files[0]).toMatchObject({
      id: 1,
      name: 'a.json',
      contentEncoding: 'utf8',
      content: '{}',
      revealed: false,
      deleted: false,
      isNew: false,
    })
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
          revealed: true,
          deleted: false,
          isNew: true,
        },
        {
          key: '2',
          name: 'b.bin',
          contentEncoding: 'base64',
          content: 'MII\nK ',
          revealed: true,
          deleted: true,
          isNew: true,
        },
      ])
    })
    expect(result.current.toSubmit()).toEqual([
      { name: 'a.txt', content: 'hi', content_encoding: 'utf8' },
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
          revealed: true,
          deleted: false,
          isNew: true,
        },
        {
          key: '2',
          name: 'a.txt',
          contentEncoding: 'utf8',
          content: '2',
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
          revealed: true,
          deleted: false,
          isNew: true,
        },
      ])
    })
    expect(result.current.validate()).toBeNull()
  })
})
