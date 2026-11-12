import { describe, expect, it } from 'vitest'
import {
  IMAGE_COMPRESS_THRESHOLD_BYTES,
  isCompressibleImage,
  shouldCompressImage,
} from '@/components/tasks/image-compress.js'

function file(name: string, type: string, size = 1): File {
  return new File([new Uint8Array(size)], name, { type })
}

describe('image upload compression rules', () => {
  it('only compresses JPEG and PNG', () => {
    expect(isCompressibleImage(file('a.jpg', 'image/jpeg'))).toBe(true)
    expect(isCompressibleImage(file('a.jpeg', ''))).toBe(true)
    expect(isCompressibleImage(file('a.png', 'image/png'))).toBe(true)
    expect(isCompressibleImage(file('a.heic', 'image/heic'))).toBe(false)
    expect(isCompressibleImage(file('a.gif', 'image/gif'))).toBe(false)
    expect(isCompressibleImage(file('a.tiff', 'image/tiff'))).toBe(false)
  })

  it('uses the 256KB threshold', () => {
    expect(shouldCompressImage(file('a.jpg', 'image/jpeg', IMAGE_COMPRESS_THRESHOLD_BYTES))).toBe(
      false,
    )
    expect(
      shouldCompressImage(file('a.jpg', 'image/jpeg', IMAGE_COMPRESS_THRESHOLD_BYTES + 1)),
    ).toBe(true)
    expect(
      shouldCompressImage(file('a.png', 'image/png', IMAGE_COMPRESS_THRESHOLD_BYTES + 1)),
    ).toBe(true)
  })
})
