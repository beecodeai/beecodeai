/**
 * CredentialFilesEditor 组件测试
 *
 * 覆盖：新建文本文件、选择（utf8/base64 自动判断）、眼睛显隐、删除/撤销、编码切换。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { describe, expect, it, vi } from 'vitest'
import {
  type CredentialFileEditorItem,
  CredentialFilesEditor,
  createNewFileEditor,
  fileToEditor,
} from '../../../../src/components/credentials/credential-files-editor'

vi.mock('sonner', () => ({
  toast: { error: vi.fn() },
}))

function makeItem(overrides: Partial<CredentialFileEditorItem> = {}): CredentialFileEditorItem {
  return {
    key: 'k1',
    name: 'sa.json',
    contentEncoding: 'utf8',
    content: '{}',
    contentLoaded: true,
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

  it('未保存文件删除后直接从草稿移除', () => {
    const onChange = vi.fn()
    render(<CredentialFilesEditor files={[makeItem()]} onChange={onChange} />)
    fireEvent.click(screen.getByTitle('删除'))
    expect(onChange).toHaveBeenCalledWith([])
  })

  it('已保存文件标记为保存后删除并可撤销', () => {
    const onChange = vi.fn()
    const saved = makeItem({ id: 7, isNew: false })
    const { rerender } = render(<CredentialFilesEditor files={[saved]} onChange={onChange} />)
    fireEvent.click(screen.getByTitle('删除'))
    expect(onChange).toHaveBeenCalledWith([expect.objectContaining({ deleted: true })])

    rerender(<CredentialFilesEditor files={[{ ...saved, deleted: true }]} onChange={onChange} />)
    expect(screen.getByText('sa.json（保存后删除）')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ deleted: false })])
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

  it('上传超过 100 KiB 的文件被拒绝，state 不变', async () => {
    const onChange = vi.fn()
    const { container } = render(<CredentialFilesEditor files={[]} onChange={onChange} />)
    const file = new File([new Uint8Array(100 * 1024 + 1)], 'big.bin')
    const input = container.querySelector('input[type=file]') as HTMLInputElement
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    fireEvent.change(input)

    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(onChange).not.toHaveBeenCalled()
  })

  it('上传导致文件数超过 32 被拒绝，state 不变', async () => {
    const onChange = vi.fn()
    const existing = Array.from({ length: 32 }, (_, i) =>
      makeItem({ key: `k${i}`, name: `f${i}.txt`, content: 'x' }),
    )
    const { container } = render(<CredentialFilesEditor files={existing} onChange={onChange} />)
    const file = new File(['new'], 'newfile.txt')
    const input = container.querySelector('input[type=file]') as HTMLInputElement
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    fireEvent.change(input)

    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(onChange).not.toHaveBeenCalled()
  })

  it('切换非法 Base64 为文本时提示错误，不修改 state 也不抛异常', () => {
    const onChange = vi.fn()
    render(
      <CredentialFilesEditor
        files={[makeItem({ contentEncoding: 'base64', content: '###非法###' })]}
        onChange={onChange}
      />,
    )
    expect(() => fireEvent.click(screen.getByText('Base64'))).not.toThrow()
    expect(toast.error).toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('唯一文件数超 32 时在读取前拒绝（arrayBuffer 未被调用）', async () => {
    const arrayBufferSpy = vi.spyOn(File.prototype, 'arrayBuffer')
    const onChange = vi.fn()
    const existing = Array.from({ length: 31 }, (_, i) =>
      makeItem({ key: `k${i}`, name: `f${i}.txt`, content: 'x' }),
    )
    const { container } = render(<CredentialFilesEditor files={existing} onChange={onChange} />)
    const fileA = new File(['a'], 'new-a.txt')
    const fileB = new File(['b'], 'new-b.txt')
    const input = container.querySelector('input[type=file]') as HTMLInputElement
    Object.defineProperty(input, 'files', { value: [fileA, fileB], configurable: true })
    fireEvent.change(input)

    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(onChange).not.toHaveBeenCalled()
    expect(arrayBufferSpy).not.toHaveBeenCalled()
    arrayBufferSpy.mockRestore()
  })

  it('大量同名输入去重后只保留一个编辑项，且只读取一次', async () => {
    const arrayBufferSpy = vi.spyOn(File.prototype, 'arrayBuffer')
    const onChange = vi.fn()
    const { container } = render(<CredentialFilesEditor files={[]} onChange={onChange} />)
    const f1 = new File(['v1'], 'dup.txt')
    const f2 = new File(['v2'], 'dup.txt')
    const f3 = new File(['v3'], 'dup.txt')
    const input = container.querySelector('input[type=file]') as HTMLInputElement
    Object.defineProperty(input, 'files', { value: [f1, f2, f3], configurable: true })
    fireEvent.change(input)

    await waitFor(() => expect(onChange).toHaveBeenCalled())
    const next = onChange.mock.calls[0][0] as CredentialFileEditorItem[]
    expect(next).toHaveLength(1)
    expect(next[0].name).toBe('dup.txt')
    expect(next[0].content).toBe('v3')
    expect(arrayBufferSpy).toHaveBeenCalledTimes(1)
    arrayBufferSpy.mockRestore()
  })

  it('文件读取失败时显示错误且不提交半成品', async () => {
    const onChange = vi.fn()
    const { container } = render(<CredentialFilesEditor files={[]} onChange={onChange} />)
    const readable = new File(['ok'], 'ok.txt')
    const broken = new File(['bad'], 'bad.txt')
    vi.spyOn(readable, 'arrayBuffer').mockResolvedValue(new TextEncoder().encode('ok').buffer)
    vi.spyOn(broken, 'arrayBuffer').mockRejectedValue(new Error('读取 bad.txt 失败'))
    const input = container.querySelector('input[type=file]') as HTMLInputElement
    Object.defineProperty(input, 'files', { value: [readable, broken], configurable: true })
    fireEvent.change(input)

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('读取 bad.txt 失败'))
    expect(onChange).not.toHaveBeenCalled()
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

  it('fileToEditor 自身拒绝超过 100 KiB 的文件（防御未来调用方绕过）', async () => {
    const file = new File([new Uint8Array(100 * 1024 + 1)], 'big.bin')
    await expect(fileToEditor(file)).rejects.toThrow()
  })
})

describe('createNewFileEditor', () => {
  it('缺少 crypto.randomUUID 时仍生成 UUID v4 本地 key', () => {
    const nativeCrypto = globalThis.crypto
    vi.stubGlobal('crypto', { getRandomValues: nativeCrypto.getRandomValues.bind(nativeCrypto) })

    try {
      expect(createNewFileEditor().key).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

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
