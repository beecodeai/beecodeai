import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useUnsavedChanges } from '@/navigation/unsaved-guard'

describe('useUnsavedChanges leaveAfterSave', () => {
  beforeEach(() => {
    // 表单页自身的历史项；守卫会在 dirty 时压一条同 URL 哨兵项
    window.history.replaceState({ idx: 1 }, '', '/home/tasks/create')
  })

  it('先撤掉守卫哨兵再离开，replace 才会替换表单页本身', async () => {
    const leave = vi.fn()
    const go = vi.fn()
    const { result } = renderHook(() => useUnsavedChanges(true, leave))

    expect(window.history.state).toEqual({ __unsavedGuard: true })

    act(() => result.current.leaveAfterSave(go))

    await waitFor(() => expect(go).toHaveBeenCalledOnce())
    // 执行 go 时当前历史项已经是表单页自身，不再是哨兵项
    expect(window.history.state?.__unsavedGuard).toBeUndefined()
    // 保存后离开不弹「保留当前内容？」
    expect(result.current.confirmOpen).toBe(false)
    expect(leave).not.toHaveBeenCalled()
  })

  it('没有哨兵项时直接执行目标跳转', () => {
    const go = vi.fn()
    const { result } = renderHook(() => useUnsavedChanges(false, () => {}))

    expect(window.history.state?.__unsavedGuard).toBeUndefined()
    act(() => result.current.leaveAfterSave(go))

    expect(go).toHaveBeenCalledOnce()
  })

  it('dirty 时系统返回仍然弹确认，不会直接离开', async () => {
    const leave = vi.fn()
    const { result } = renderHook(() => useUnsavedChanges(true, leave))

    act(() => {
      window.history.back()
    })

    await waitFor(() => expect(result.current.confirmOpen).toBe(true))
    expect(window.history.state).toEqual({ __unsavedGuard: true })
    expect(leave).not.toHaveBeenCalled()
  })
})
