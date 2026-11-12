import { fireEvent, render, screen } from '@testing-library/react'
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
    expect(screen.getByText('已选 2 张 · 共 2 KB')).toBeInTheDocument()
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
