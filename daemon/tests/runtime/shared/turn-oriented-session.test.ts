/**
 * TurnOrientedSession 基类死亡路径资源泄漏修复测试
 *
 * 覆盖场景：
 * 1. markDead() 触发 doClose exactly-once
 * 2. steer throw → markDead → doClose exactly-once
 * 3. launchTurn throw → markDead → doClose exactly-once
 * 4. 显式 close() 触发 doClose exactly-once
 * 5. markDead 后再 close() → doClose 仍只跑一次
 * 6. 并发 close() → doClose 仍只跑一次
 * 7. markDead(error) 后 messages() 先 drain 已 push 的消息再抛 deathError
 * 8. 显式 close() 后 messages() 正常结束不抛
 * 9. markDead 后 messages() 抛出的 deathError 触发 sdk-adapter onDead
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import { TurnOrientedSession } from '../../../src/runtime/shared/turn-oriented-session'

/**
 * 创建一个可控的 TurnOrientedSession 测试子类
 */
class TestableSession extends TurnOrientedSession {
  readonly sessionId: string
  doCloseCalls = 0
  doCloseImpl: () => Promise<void> = async () => {}

  constructor(sessionId = 'test-session') {
    super()
    this.sessionId = sessionId
  }

  // 暴露 protected 方法供测试使用
  override pushOutput(message: SDKMessage): void {
    super.pushOutput(message)
  }
  override markDead(error?: unknown): void {
    super.markDead(error)
  }

  protected async launchTurn(_text: string): Promise<void> {
    // 默认：no-op，子类测试可覆盖
  }

  protected async steer(_text: string): Promise<boolean> {
    return true
  }

  protected async doInterrupt(): Promise<void> {}

  protected async doClose(): Promise<void> {
    this.doCloseCalls++
    await this.doCloseImpl()
  }
}

describe('TurnOrientedSession death paths → doClose exactly-once', () => {
  // ── 场景 1: markDead 触发 doClose ──────────────────────────────
  it('markDead() triggers doClose once', async () => {
    const session = new TestableSession()
    // 启动一个 turn 使状态变为 turn-running
    await session.prompt({ inputId: crypto.randomUUID(), text: 'start' })

    // 通过 pushOutput + markDead 模拟死亡
    session.pushOutput({ type: 'result', subtype: 'error' } as unknown as SDKMessage)
    session.markDead('test death')

    // 等待 queueMicrotask 执行
    await vi.waitFor(
      () => {
        expect(session.doCloseCalls).toBe(1)
      },
      { timeout: 1000 },
    )
  })

  // ── 场景 2: steer throw → markDead → doClose ───────────────────
  it('steer throw → markDead → doClose once', async () => {
    const session = new TestableSession()
    // 第一次 prompt 成功
    await session.prompt({ inputId: crypto.randomUUID(), text: 'start' })

    // steer 抛错
    session.steer = async () => {
      throw new Error('steer failed')
    }

    const result = await session.prompt({ inputId: crypto.randomUUID(), text: 'inject' })
    expect(result).toEqual({ disposition: 'failed', reason: 'steer failed' })

    // 等待 queueMicrotask
    await vi.waitFor(
      () => {
        expect(session.doCloseCalls).toBe(1)
      },
      { timeout: 1000 },
    )
  })

  // ── 场景 3: launchTurn throw → markDead → doClose ──────────────
  it('launchTurn throw → markDead → doClose once', async () => {
    const session = new TestableSession()
    session.launchTurn = async () => {
      throw new Error('launch failed')
    }

    const result = await session.prompt({ inputId: crypto.randomUUID(), text: 'start' })
    expect(result).toEqual({ disposition: 'failed', reason: 'launch failed' })

    await vi.waitFor(
      () => {
        expect(session.doCloseCalls).toBe(1)
      },
      { timeout: 1000 },
    )
  })

  // ── 场景 4: 显式 close() 触发 doClose ──────────────────────────
  it('explicit close() triggers doClose once', async () => {
    const session = new TestableSession()
    await session.close()
    expect(session.doCloseCalls).toBe(1)
  })

  // ── 场景 5: markDead 后 close() → doClose 仍只跑一次 ───────────
  it('markDead then close() → doClose still only once', async () => {
    const session = new TestableSession()
    session.markDead('death first')

    // 等待 queueMicrotask 执行 doClose
    await vi.waitFor(
      () => {
        expect(session.doCloseCalls).toBe(1)
      },
      { timeout: 1000 },
    )

    // 再显式 close
    await session.close()
    // doClose 仍然只跑了 1 次
    expect(session.doCloseCalls).toBe(1)
  })

  // ── 场景 6: 并发 close() → doClose 仍只跑一次 ──────────────────
  it('concurrent close() → doClose still only once', async () => {
    const session = new TestableSession()
    await Promise.all([session.close(), session.close(), session.close()])
    expect(session.doCloseCalls).toBe(1)
  })

  it('concurrent close() → second close waits for cleanup to complete', async () => {
    const session = new TestableSession()
    let doCloseResolved = false
    session.doCloseImpl = async () => {
      await new Promise((r) => setTimeout(r, 50))
      doCloseResolved = true
    }

    // 启动两个并发 close
    const close1 = session.close()
    const close2 = session.close()

    // 第二个 close 应该等待 cleanup 完成
    await close2
    expect(doCloseResolved).toBe(true)

    await close1
    expect(session.doCloseCalls).toBe(1)
  })

  // ── 场景 7: markDead(error) 后 messages() 先 drain 再抛 deathError ──
  it('markDead(error) → messages() drains pushed messages then throws deathError', async () => {
    const session = new TestableSession()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'start' })

    // push 一条消息再 markDead
    session.pushOutput({
      type: 'result',
      subtype: 'success',
      text: 'done',
    } as unknown as SDKMessage)
    session.markDead('session died')

    const collected: unknown[] = []
    let deathErr: unknown = null
    try {
      for await (const msg of session.messages()) {
        if ((msg as { rawContentType?: string }).rawContentType !== 'control_fact') {
          collected.push(msg)
        }
      }
    } catch (err) {
      deathErr = err
    }

    // 先收到了 push 的消息
    expect(collected.length).toBe(1)
    // 然后抛出了 deathError
    expect(deathErr).toBe('session died')
  })

  // ── 场景 8: 显式 close() 后 messages() 正常结束 ────────────────
  it('explicit close() → messages() ends normally, no throw', async () => {
    const session = new TestableSession()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'start' })

    // 先 close
    session.close().catch(() => {})

    const collected: unknown[] = []
    let threw = false
    try {
      for await (const msg of session.messages()) {
        if ((msg as { rawContentType?: string }).rawContentType !== 'control_fact') {
          collected.push(msg)
        }
      }
    } catch {
      threw = true
    }

    expect(collected.length).toBe(0)
    expect(threw).toBe(false)
  })

  // ── 场景 9: prompt dropped after dead ──────────────────────────
  it('prompt returns dropped after markDead', async () => {
    const session = new TestableSession()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'start' })
    session.markDead('dead')

    const result = await session.prompt({ inputId: crypto.randomUUID(), text: 'after dead' })
    expect(result).toEqual({ disposition: 'dropped', reason: 'session-dead' })
  })

  // ── 场景 10: markDead 幂等 ─────────────────────────────────────
  it('markDead called multiple times → doClose still once', async () => {
    const session = new TestableSession()
    session.markDead('death 1')
    session.markDead('death 2')
    session.markDead('death 3')

    await vi.waitFor(
      () => {
        expect(session.doCloseCalls).toBe(1)
      },
      { timeout: 1000 },
    )
  })
})
