import { describe, expect, it } from 'vitest'
import { canUpgradeOnPlatform, shouldShowAppUpgradeNote } from '@/pages/computers/daemon-version'

const OLD = '20260816051456-aaaaaaaaaaaa'
const NEW = '20260816051457-bbbbbbbbbbbb'
const SAME_SECOND_OTHER_SHA = '20260816051456-cccccccccccc'

describe('daemon upgrade platform rules', () => {
  it('does not offer an artifact upgrade on Android', () => {
    expect(canUpgradeOnPlatform('android', OLD, NEW)).toBe(false)
    expect(canUpgradeOnPlatform('linux', OLD, NEW)).toBe(true)
    expect(canUpgradeOnPlatform('windows', OLD, NEW)).toBe(true)
    expect(canUpgradeOnPlatform('macos', OLD, NEW)).toBe(true)
    expect(canUpgradeOnPlatform('android', null, NEW)).toBe(false)
    expect(canUpgradeOnPlatform('linux', OLD, OLD)).toBe(false)
  })

  it('shows the App upgrade note only when the Android running build is older', () => {
    expect(shouldShowAppUpgradeNote('android', OLD, NEW)).toBe(true)
    expect(shouldShowAppUpgradeNote('android', NEW, OLD)).toBe(false)
    expect(shouldShowAppUpgradeNote('android', OLD, OLD)).toBe(false)
    expect(shouldShowAppUpgradeNote('linux', OLD, NEW)).toBe(false)
    expect(shouldShowAppUpgradeNote('android', null, NEW)).toBe(false)
    expect(shouldShowAppUpgradeNote('android', OLD, null)).toBe(false)
    expect(shouldShowAppUpgradeNote('android', undefined, NEW)).toBe(false)
    // 同一秒的重建不判新旧，避免把重建误报成落后。
    expect(shouldShowAppUpgradeNote('android', SAME_SECOND_OTHER_SHA, OLD)).toBe(false)
  })
})
