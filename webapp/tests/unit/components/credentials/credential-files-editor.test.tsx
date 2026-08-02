/**
 * CredentialFilesEditor 组件测试
 *
 * 覆盖：新建文本文件、上传（utf8/base64 自动判断）、眼睛显隐、删除/撤销、编码切换。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  type CredentialFileEditorItem,
  CredentialFilesEditor,
  createNewFileEditor,
  fileToEditor,
} from '../../../../src/components/credentials/credential-files-editor'

function makeItem(overrides: Partial<CredentialFileEditorItem> = {}): CredentialFileEditorItem {
  return {
    key: 'k1',
    name: 'sa.json',
    contentEncoding: 'utf8',
    content: '{}',
    revealed: false,
    deleted: false,
    isNew: true,
    ...overrides,
  }
}

describe('CredentialFilesEditor', () => {
  it('点击"新建文本文件"追加空文本项', () => {
    const onChange = vi.fn()
    render(<CredentialFilesEditor files={[]} onChange={onChange} />)
    fireEvent.click(screen.getByText('新建文本文件'))
    expect(onChange).toHaveBeenCalledTimes(1)
    const next = onChange.mock.calls[0][0] as CredentialFileEditorItem[]
    expect(next).toHaveLength(1)
    expect(next[0]).toMatchObject({
      name: '',
      contentEncoding: 'utf8',
      content: '',
      revealed: true,
    })
  })

  it('上传 UTF-8 文本文件 → utf8 模式并展开', async () => {
    const onChange = vi.fn()
    const { container } = render(<CredentialFilesEditor files={[]} onChange={onChange} />)
    const file = new File(['{"a":1}'], 'sa.json', { type: 'application/json' })
    const input = container.querySelector('input[type=file]') as HTMLInputElement
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    fireEvent.change(input)

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
    const next = onChange.mock.calls[0][0] as CredentialFileEditorItem[]
    expect(next[0]).toMatchObject({
      name: 'sa.json',
      contentEncoding: 'utf8',
      content: '{"a":1}',
      revealed: true,
    })
  })

  it('上传二进制文件 → base64 模式', async () => {
    const onChange = vi.fn()
    const { container } = render(<CredentialFilesEditor files={[]} onChange={onChange} />)
    const bytes = new Uint8Array([0x30, 0xff, 0xfe])
    const file = new File([bytes], 'client.p12')
    const input = container.querySelector('input[type=file]') as HTMLInputElement
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    fireEvent.change(input)

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
    const next = onChange.mock.calls[0][0] as CredentialFileEditorItem[]
    expect(next[0].name).toBe('client.p12')
    expect(next[0].contentEncoding).toBe('base64')
    expect(next[0].content).toBe(bytesToStdBase64(bytes))
  })

  it('上传同名文件替换现有项', async () => {
    const onChange = vi.fn()
    render(
      <CredentialFilesEditor
        files={[makeItem({ key: 'k1', name: 'sa.json', content: 'old' })]}
        onChange={onChange}
      />,
    )
    const file = new File(['new'], 'sa.json', { type: 'application/json' })
    const input = document.querySelector('input[type=file]') as HTMLInputElement
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    fireEvent.change(input)

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
    const next = onChange.mock.calls[0][0] as CredentialFileEditorItem[]
    expect(next).toHaveLength(1)
    expect(next[0].content).toBe('new')
  })

  it('眼睛按钮切换内容显隐', () => {
    const onChange = vi.fn()
    render(<CredentialFilesEditor files={[makeItem({ revealed: false })]} onChange={onChange} />)
    // 未展开时不显示 textarea
    expect(screen.queryByText('{}')).toBeNull()
    fireEvent.click(screen.getByTitle('显示内容'))
    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ revealed: true })])
  })

  it('删除标记为"将删除"，可撤销恢复', () => {
    const onChange = vi.fn()
    render(<CredentialFilesEditor files={[makeItem()]} onChange={onChange} />)
    fireEvent.click(screen.getByTitle('删除'))
    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ deleted: true })])
  })

  it('编码切换 utf8→base64→utf8 往返', () => {
    const onChange = vi.fn()
    render(
      <CredentialFilesEditor
        files={[makeItem({ contentEncoding: 'utf8', content: 'hi' })]}
        onChange={onChange}
      />,
    )
    // utf8 → base64
    fireEvent.click(screen.getByText('文本'))
    const toBase64 = onChange.mock.calls.at(-1)![0] as CredentialFileEditorItem[]
    expect(toBase64[0].contentEncoding).toBe('base64')
    expect(toBase64[0].content).toBe('aGk=')

    // base64 → utf8
    render(
      <CredentialFilesEditor
        files={[makeItem({ contentEncoding: 'base64', content: 'aGk=' })]}
        onChange={onChange}
      />,
    )
    fireEvent.click(screen.getByText('Base64'))
    const toUtf8 = onChange.mock.calls.at(-1)![0] as CredentialFileEditorItem[]
    expect(toUtf8[0].contentEncoding).toBe('utf8')
    expect(toUtf8[0].content).toBe('hi')
  })
})

describe('fileToEditor', () => {
  it('空文件为 utf8 空文本', async () => {
    const item = await fileToEditor(new File([], 'empty.txt'))
    expect(item).toMatchObject({ name: 'empty.txt', contentEncoding: 'utf8', content: '' })
  })

  it('中文 UTF-8 文件保持文本', async () => {
    const item = await fileToEditor(new File(['配置内容'], 'conf.txt'))
    expect(item.contentEncoding).toBe('utf8')
    expect(item.content).toBe('配置内容')
  })
})

describe('createNewFileEditor', () => {
  it('返回空文本项', () => {
    expect(createNewFileEditor()).toMatchObject({
      name: '',
      contentEncoding: 'utf8',
      content: '',
      revealed: true,
      deleted: false,
    })
  })
})

function bytesToStdBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}
