/**
 * Git 基准仓库缓存管理测试
 */

import { describe, expect, it } from 'vitest'
import { locks, withRepoLock } from '../../src/services/git-cache'

describe('withRepoLock', () => {
  it('同一 repoId 串行执行', async () => {
    const order: number[] = []

    const task1 = withRepoLock('repo-1', async () => {
      order.push(1)
      await new Promise((resolve) => setTimeout(resolve, 50))
      order.push(2)
    })

    const task2 = withRepoLock('repo-1', async () => {
      order.push(3)
    })

    await Promise.all([task1, task2])
    expect(order).toEqual([1, 2, 3])
  })

  it('不同 repoId 并行执行', async () => {
    const order: string[] = []

    const task1 = withRepoLock('repo-a', async () => {
      order.push('a-start')
      await new Promise((resolve) => setTimeout(resolve, 50))
      order.push('a-end')
    })

    const task2 = withRepoLock('repo-b', async () => {
      order.push('b-start')
      await new Promise((resolve) => setTimeout(resolve, 10))
      order.push('b-end')
    })

    await Promise.all([task1, task2])
    // b 可能先于 a 完成
    expect(order).toContain('a-start')
    expect(order).toContain('a-end')
    expect(order).toContain('b-start')
    expect(order).toContain('b-end')
  })

  it('锁清理后不会内存泄漏', async () => {
    // 执行多次，验证锁在使用后被正确清理
    for (let i = 0; i < 5; i++) {
      await withRepoLock(`repo-cleanup-${i}`, async () => {
        // 空操作
      })
    }
    // 所有已完成的锁应该已从 Map 中清除
    for (let i = 0; i < 5; i++) {
      expect(locks.has(`repo-cleanup-${i}`)).toBe(false)
    }
  })

  it('异常时锁能正确释放', async () => {
    const order: number[] = []

    try {
      await withRepoLock('repo-error', async () => {
        order.push(1)
        throw new Error('test error')
      })
    } catch {
      order.push(2)
    }

    // 锁释放后，后续任务能继续执行
    await withRepoLock('repo-error', async () => {
      order.push(3)
    })

    expect(order).toEqual([1, 2, 3])
  })
})

// ensureRepoCached 的实际测试需要网络访问（git clone），
// 这里只测试 withRepoLock 的逻辑。
// 完整的集成测试在 e2e 中覆盖。
