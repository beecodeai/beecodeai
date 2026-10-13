import { describe, expect, it } from 'vitest'
import {
  COVER_FIRST_FRAME_SECONDS,
  coverSeekSeconds,
} from '@/components/attachment-preview/media-cover'

describe('coverSeekSeconds', () => {
  it('returns a small non-zero offset that stays inside the first frame', () => {
    expect(coverSeekSeconds(219.9)).toBe(COVER_FIRST_FRAME_SECONDS)
    // 0.001s 落在第 0 帧内：即便 120fps（第 0 帧 = [0, 0.0083)）也成立
    expect(coverSeekSeconds(219.9)).toBeGreaterThan(0)
    expect(coverSeekSeconds(219.9)).toBeLessThan(1 / 120)
  })

  it('narrows the offset for a video shorter than the default', () => {
    expect(coverSeekSeconds(0.0015)).toBe(0.00075)
  })

  it('returns null for durations that cannot be sought', () => {
    expect(coverSeekSeconds(0)).toBeNull()
    expect(coverSeekSeconds(-1)).toBeNull()
    expect(coverSeekSeconds(Number.NaN)).toBeNull()
    expect(coverSeekSeconds(Number.POSITIVE_INFINITY)).toBeNull()
  })
})
