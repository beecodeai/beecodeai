/**
 * Credential 编辑页保存逻辑测试
 *
 * 覆盖：编辑模式统一保存时，清空的 description/instructions 以空字符串提交（而非 undefined
 * 的"不修改"语义），确保用户能真正清空已有字段。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CredentialCreate } from '../../../../src/pages/credentials/create'

const { updateMock, getMock, listMock } = vi.hoisted(() => ({
  updateMock: vi.fn(),
  getMock: vi.fn(),
  listMock: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    credential: {
      list: listMock,
      get: getMock,
      create: vi.fn(),
      update: updateMock,
      delete: vi.fn(),
    },
  }),
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

describe('CredentialCreate 编辑保存', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('清空 description/instructions 后以空字符串提交（而非 undefined）', async () => {
    getMock.mockResolvedValue({
      id: 'c1',
      name: '凭证',
      description: '旧描述',
      instructions: '旧说明',
      env_text: 'K=V',
      files: [],
      created_at: 0,
      updated_at: 0,
    })
    updateMock.mockResolvedValue({
      id: 'c1',
      name: '凭证',
      description: '',
      instructions: '',
      env_configured: true,
      files: [],
      created_at: 0,
      updated_at: 0,
    })
    listMock.mockResolvedValue([])

    render(
      <MemoryRouter initialEntries={['/credentials/c1/edit']}>
        <Routes>
          <Route path="/credentials/:id/edit" element={<CredentialCreate />} />
        </Routes>
      </MemoryRouter>,
    )

    // 等待编辑数据加载
    await screen.findByDisplayValue('旧描述')

    // 清空描述与访问说明
    fireEvent.change(screen.getByPlaceholderText('简短描述'), { target: { value: '' } })
    fireEvent.change(screen.getByPlaceholderText('此系统的访问方式，如网址、账号、使用方法'), {
      target: { value: '' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(updateMock).toHaveBeenCalled())
    const params = updateMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.description).toBe('')
    expect(params.instructions).toBe('')
    expect(params.name).toBe('凭证')
  })

  it('编辑时未修改的字段按加载值原样提交', async () => {
    getMock.mockResolvedValue({
      id: 'c1',
      name: '凭证',
      description: '描述',
      instructions: '说明',
      env_text: 'K=V',
      files: [],
      created_at: 0,
      updated_at: 0,
    })
    updateMock.mockResolvedValue({})
    listMock.mockResolvedValue([])

    render(
      <MemoryRouter initialEntries={['/credentials/c1/edit']}>
        <Routes>
          <Route path="/credentials/:id/edit" element={<CredentialCreate />} />
        </Routes>
      </MemoryRouter>,
    )

    await screen.findByDisplayValue('描述')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(updateMock).toHaveBeenCalled())
    const params = updateMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.description).toBe('描述')
    expect(params.instructions).toBe('说明')
  })
})
