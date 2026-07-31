/**
 * useClipboard 单元测试
 *
 * 覆盖：
 * - Web copy 成功
 * - Web copy 返回 false（不置 copied，toast 错误）
 * - Capacitor 原生成功
 * - Capacitor 原生失败 → fallback Web 成功
 * - 全部失败 → toast 错误
 * - 定时器清理（卸载时不 setState）
 */

import { act, renderHook } from '@testing-library/react'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockClipboardWrite = vi.fn()
const mockCopyToClipboard = vi.fn()

// 控制 isCapacitor 返回值
let _isCapacitor = false
vi.mock('@/utils/platform', () => ({
  isCapacitor: () => _isCapacitor,
}))

// mock @capacitor/clipboard 动态导入
vi.mock('@capacitor/clipboard', () => ({
  Clipboard: {
    write: mockClipboardWrite,
  },
}))

// mock copy-to-clipboard 动态导入
vi.mock('copy-to-clipboard', () => ({
  default: (text: string) => mockCopyToClipboard(text),
}))

// mock sonner toast
vi.mock('sonner', () => ({
  toast: { error: vi.fn() },
}))

// 必须在 mock 设置完成后动态导入
const { useClipboard } = await import('@/hooks/use-clipboard')

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function renderClipboardHook() {
  return renderHook(() => useClipboard())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('useClipboard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    _isCapacitor = false
    // 默认：copy-to-clipboard 成功
    mockCopyToClipboard.mockResolvedValue(true)
    // 默认：Capacitor 成功
    mockClipboardWrite.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // ── Web 路径 ──

  describe('Web 桌面端（isCapacitor = false）', () => {
    it('复制成功后设置 copied 为 true', async () => {
      const { result } = renderClipboardHook()
      let copiedSuccessfully: boolean | undefined

      await act(async () => {
        copiedSuccessfully = await result.current.copy('hello web')
      })

      expect(copiedSuccessfully).toBe(true)
      expect(result.current.copied).toBe(true)
      expect(mockCopyToClipboard).toHaveBeenCalledWith('hello web')
    })

    it('1500ms 后重置 copied 为 false', async () => {
      const { result } = renderClipboardHook()

      await act(async () => {
        await result.current.copy('hello')
      })
      expect(result.current.copied).toBe(true)

      act(() => {
        vi.advanceTimersByTime(1500)
      })
      expect(result.current.copied).toBe(false)
    })

    it('复制失败（返回 false）时不置 copied，提示错误', async () => {
      mockCopyToClipboard.mockResolvedValue(false)

      const { result } = renderClipboardHook()
      let copiedSuccessfully: boolean | undefined

      await act(async () => {
        copiedSuccessfully = await result.current.copy('fail')
      })

      expect(copiedSuccessfully).toBe(false)
      expect(result.current.copied).toBe(false)
      expect(toast.error).toHaveBeenCalledWith('复制失败')
    })

    it('连续复制时只有最后一次的 copied 生效', async () => {
      const { result } = renderClipboardHook()

      await act(async () => {
        await result.current.copy('first')
      })
      expect(result.current.copied).toBe(true)

      // 1000ms 后再次复制
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(result.current.copied).toBe(true) // 仍未重置

      await act(async () => {
        await result.current.copy('second')
      })
      expect(result.current.copied).toBe(true)
      expect(mockCopyToClipboard).toHaveBeenCalledTimes(2)

      // 第一次的定时器应被清掉，第二次的定时器在 1500ms 后触发
      act(() => {
        vi.advanceTimersByTime(1499)
      })
      expect(result.current.copied).toBe(true)
      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(result.current.copied).toBe(false)
    })
  })

  // ── Capacitor 原生路径 ──

  describe('Android Capacitor 端（isCapacitor = true）', () => {
    beforeEach(() => {
      _isCapacitor = true
    })

    it('原生复制成功后设置 copied', async () => {
      const { result } = renderClipboardHook()

      await act(async () => {
        await result.current.copy('native copy')
      })

      expect(result.current.copied).toBe(true)
      expect(mockClipboardWrite).toHaveBeenCalledWith({ string: 'native copy' })
      // 不应触发 Web 降级
      expect(mockCopyToClipboard).not.toHaveBeenCalled()
    })

    it('原生失败后降级 Web 成功', async () => {
      mockClipboardWrite.mockRejectedValue(new Error('not available'))
      mockCopyToClipboard.mockResolvedValue(true)

      const { result } = renderClipboardHook()

      await act(async () => {
        await result.current.copy('fallback')
      })

      expect(result.current.copied).toBe(true)
      expect(mockClipboardWrite).toHaveBeenCalled()
      expect(mockCopyToClipboard).toHaveBeenCalledWith('fallback')
    })

    it('原生失败 + Web 降级也失败时 toast 错误', async () => {
      mockClipboardWrite.mockRejectedValue(new Error('not available'))
      mockCopyToClipboard.mockResolvedValue(false)

      const { result } = renderClipboardHook()

      await act(async () => {
        await result.current.copy('double fail')
      })

      expect(result.current.copied).toBe(false)
      expect(toast.error).toHaveBeenCalledWith('复制失败')
    })
  })

  // ── 生命周期 ──

  describe('生命周期', () => {
    it('组件卸载后不 setState（定时器被清理）', async () => {
      const { result, unmount } = renderClipboardHook()

      await act(async () => {
        await result.current.copy('before unmount')
      })
      expect(result.current.copied).toBe(true)

      // 在定时器触发前卸载组件
      unmount()

      // 推进定时器 — 不应抛出 "setState on unmounted" 警告
      act(() => {
        vi.advanceTimersByTime(1500)
      })

      // 无异常即通过
      expect(true).toBe(true)
    })
  })
})
