import { describe, expect, it } from 'vitest'
import { handOffTaskShare, takeTaskShare, useShareTargetStore } from '@/services/share-target-store'

const share = {
  id: 'share-1',
  taskId: 7,
  text: '内容',
  items: [],
}

describe('share-target-store', () => {
  it('同一个分享只能被取走一次，重复进入不会重复追加', () => {
    handOffTaskShare(share)
    expect(takeTaskShare(7)).toMatchObject({ id: 'share-1' })
    expect(takeTaskShare(7)).toBeNull()
    expect(useShareTargetStore.getState().pending).toBeNull()
  })

  it('任务不匹配时不动交接项，留给目标任务消费', () => {
    handOffTaskShare({ ...share, id: 'share-2', taskId: 9 })
    expect(takeTaskShare(7)).toBeNull()
    expect(takeTaskShare(9)).toMatchObject({ id: 'share-2' })
  })

  it('每次交接都递增 version，供「分享到当前任务」触发消费', () => {
    const before = useShareTargetStore.getState().version
    handOffTaskShare({ ...share, id: 'share-3' })
    expect(useShareTargetStore.getState().version).toBe(before + 1)
  })
})
