import { describe, expect, it, vi } from 'vitest'
import { GlobalEventPublisher } from '../../src/global-events.js'
import { TaskEventPublisher } from '../../src/task-event-publisher.js'

/**
 * 监听器抛错是订阅方自己的 bug，不能中断其它订阅方；同时必须留一条日志，
 * 否则该订阅方漏掉的事件没有任何痕迹。
 */
describe('event publishers', () => {
  it('logs a throwing Task listener and still delivers to the rest', () => {
    const publisher = new TaskEventPublisher()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const seen: number[] = []
    publisher.subscribe(1, () => {
      throw new Error('task listener exploded')
    })
    publisher.subscribe(1, (event) => seen.push(event.id))

    publisher.publish({ id: 7, taskId: 1 })

    expect(seen).toEqual([7])
    expect(warn).toHaveBeenCalledWith(
      '[catch]',
      expect.objectContaining({ scope: 'events.taskListener', message: 'task listener exploded' }),
    )
    warn.mockRestore()
  })

  it('logs a throwing global listener and still delivers to the rest', () => {
    const publisher = new GlobalEventPublisher()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const seen: number[] = []
    publisher.subscribe(() => {
      throw new Error('global listener exploded')
    })
    publisher.subscribe((event) => {
      if (event.type === 'computer.updated') seen.push(event.computerId)
    })

    publisher.publish({ type: 'computer.updated', computerId: 3 })

    expect(seen).toEqual([3])
    expect(warn).toHaveBeenCalledWith(
      '[catch]',
      expect.objectContaining({
        scope: 'events.globalListener',
        message: 'global listener exploded',
      }),
    )
    warn.mockRestore()
  })
})
