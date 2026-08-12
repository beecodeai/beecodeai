/**
 * #190 新语义测试: InputInbox 有界队列
 */

import { describe, expect, it } from 'vitest'
import { InputInbox } from '../../src/runtime/shared/input-inbox'

describe('InputInbox', () => {
  it('push + asyncIterator 产出一条消息', async () => {
    const inbox = new InputInbox<number>()
    await inbox.push(42)
    inbox.close()

    const items: number[] = []
    for await (const v of inbox) items.push(v)

    expect(items).toEqual([42])
  })

  it('多条 push 按 FIFO 顺序', async () => {
    const inbox = new InputInbox<number>()
    await inbox.push(1)
    await inbox.push(2)
    await inbox.push(3)
    inbox.close()

    const items: number[] = []
    for await (const v of inbox) items.push(v)

    expect(items).toEqual([1, 2, 3])
  })

  it('close() 让 iterator 返回 done', async () => {
    const inbox = new InputInbox<number>()
    inbox.close()

    const items: number[] = []
    for await (const v of inbox) items.push(v)

    expect(items).toEqual([])
  })

  it('push 后 close 仍能消费', async () => {
    const inbox = new InputInbox<number>()
    await inbox.push(7)
    inbox.close()

    const items: number[] = []
    for await (const v of inbox) items.push(v)

    expect(items).toEqual([7])
  })

  it('close() 释放 push 等待者', async () => {
    const inbox = new InputInbox<string>(2) // small cap
    await inbox.push('a')
    await inbox.push('b')

    // Push waiter on full queue — released by close
    const pushPromise = inbox.push('c')
    inbox.close()

    const result = await pushPromise // should not block
    expect(result).toBe(false)
  })

  it('close() 后 push 返回 false', async () => {
    const inbox = new InputInbox<number>()
    inbox.close()
    await expect(inbox.push(99)).resolves.toBe(false)

    const items: number[] = []
    for await (const v of inbox) items.push(v)

    expect(items).toEqual([])
  })

  it('push 成功入队时返回 true', async () => {
    const inbox = new InputInbox<number>()

    await expect(inbox.push(99)).resolves.toBe(true)
  })

  it('isClosed 反映关闭状态', () => {
    const inbox = new InputInbox()
    expect(inbox.isClosed).toBe(false)
    inbox.close()
    expect(inbox.isClosed).toBe(true)
  })
})
