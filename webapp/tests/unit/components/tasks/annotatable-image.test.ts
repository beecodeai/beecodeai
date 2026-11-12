import { describe, expect, it, vi } from 'vitest'
import { isAnnotatableImage } from '@/components/tasks/annotatable-image.js'

function file(name: string, type: string): File {
  return new File(['x'], name, { type })
}

describe('isAnnotatableImage', () => {
  it('accepts known decodable image formats without probing', async () => {
    const probe = vi.fn()
    vi.stubGlobal('createImageBitmap', probe)
    await expect(isAnnotatableImage(file('a.jpg', 'image/jpeg'))).resolves.toBe(true)
    await expect(isAnnotatableImage(file('a.png', ''))).resolves.toBe(true)
    await expect(isAnnotatableImage(file('a.svg', 'image/svg+xml'))).resolves.toBe(true)
    expect(probe).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('rejects known undecodable formats even when the MIME is empty', async () => {
    await expect(isAnnotatableImage(file('a.heic', ''))).resolves.toBe(false)
    await expect(isAnnotatableImage(file('a.tiff', 'image/tiff'))).resolves.toBe(false)
    await expect(isAnnotatableImage(file('a.psd', ''))).resolves.toBe(false)
  })

  it('probes unknown image formats and falls back to a file node', async () => {
    const bitmap = { close: vi.fn() }
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockResolvedValueOnce(bitmap).mockRejectedValueOnce(new Error('no decoder')),
    )
    await expect(isAnnotatableImage(file('a.avif', 'image/avif'))).resolves.toBe(true)
    await expect(isAnnotatableImage(file('b.avif', 'image/avif'))).resolves.toBe(false)
    expect(bitmap.close).toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('rejects non-image files', async () => {
    await expect(isAnnotatableImage(file('a.txt', 'text/plain'))).resolves.toBe(false)
    await expect(isAnnotatableImage(file('a.pdf', 'application/pdf'))).resolves.toBe(false)
  })
})
