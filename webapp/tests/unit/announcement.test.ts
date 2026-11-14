import { describe, expect, it } from 'vitest'
import { isAnnouncementActive } from '@/services/announcement'

describe('announcement expiry', () => {
  it('无 endsAt 不过期', () => {
    expect(isAnnouncementActive({ endsAt: null })).toBe(true)
  })

  it('endsAt 在未来有效', () => {
    expect(isAnnouncementActive({ endsAt: '2999-01-01T00:00:00+08:00' })).toBe(true)
  })

  it('endsAt 已过或非法格式按不过期', () => {
    expect(isAnnouncementActive({ endsAt: '2000-01-01T00:00:00+08:00' })).toBe(false)
    expect(isAnnouncementActive({ endsAt: 'not-a-date' })).toBe(true)
  })
})
