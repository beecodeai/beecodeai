import { describe, expect, it } from 'vitest'
import { IMAGE_SCALE_FLOOR, imageMaxScale } from '@/utils/image-zoom'

describe('imageMaxScale', () => {
  it('整页大图按原图 1:1 算上限', () => {
    // 1440×7480 的落地页截图在手机预览区里只有约 108 宽，1:1 需要约 13.3 倍。
    expect(imageMaxScale(1440, 108)).toBeCloseTo(13.33, 2)
    expect(imageMaxScale(2880, 108)).toBeCloseTo(26.67, 2)
  })

  it('小图保留 4 倍下限', () => {
    // 1080 宽的手机截图在 360 宽里 1:1 只需 3 倍，仍然允许放到 4 倍。
    expect(imageMaxScale(1080, 360)).toBe(IMAGE_SCALE_FLOOR)
    expect(imageMaxScale(500, 300)).toBe(IMAGE_SCALE_FLOOR)
  })

  it('尺寸还没量出来时退回 4 倍', () => {
    expect(imageMaxScale(0, 108)).toBe(IMAGE_SCALE_FLOOR)
    expect(imageMaxScale(1440, 0)).toBe(IMAGE_SCALE_FLOOR)
    expect(imageMaxScale(Number.NaN, 108)).toBe(IMAGE_SCALE_FLOOR)
  })
})
