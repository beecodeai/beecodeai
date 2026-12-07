import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ImageUploadSheet } from '@/components/tasks/image-upload-sheet.js'

const createObjectURL = vi.fn(() => 'blob:preview')
const revokeObjectURL = vi.fn()

function file(name: string, size = 1000): File {
  return new File([new Uint8Array(size)], name, { type: 'image/jpeg' })
}

describe('ImageUploadSheet', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true })
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    Reflect.deleteProperty(window, 'matchMedia')
  })

  function mockDesktopViewport() {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(min-width: 768px)',
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
  }

  it('desktop mask click does not discard already selected files', async () => {
    mockDesktopViewport()
    const onCancel = vi.fn()
    render(<ImageUploadSheet open files={[file('a.jpg')]} onCancel={onCancel} onUpload={vi.fn()} />)
    // Radix 的 outside 监听在挂载后 setTimeout(0) 才注册。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    fireEvent.pointerDown(document.body)
    fireEvent.mouseDown(document.body)
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('defaults to compression, keeps the original copy on one line, and can upload originals', () => {
    const onUpload = vi.fn()
    render(
      <ImageUploadSheet
        open
        files={[file('a.jpg'), file('b.jpg')]}
        onCancel={vi.fn()}
        onUpload={onUpload}
      />,
    )

    expect(screen.getByText('上传图片')).toBeInTheDocument()
    expect(screen.getByText('已选 2 张 · 共 2.0 KiB')).toBeInTheDocument()
    expect(screen.getByText('默认压缩后上传，更快、更省空间。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '取消' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '上传' }))
    expect(onUpload).toHaveBeenLastCalledWith(false)

    fireEvent.click(screen.getByRole('checkbox'))
    expect(screen.getByText('将上传原图，图片较大时上传会更慢。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '上传' }))
    expect(onUpload).toHaveBeenLastCalledWith(true)
  })
})
