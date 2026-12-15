import { describe, expect, it, vi } from 'vitest'

const { createWorkerServer } = vi.hoisted(() => ({
  createWorkerServer: vi.fn(() => ({ start: vi.fn(), closed: Promise.resolve() })),
}))

vi.mock('../../../src/runtime/worker/worker-server.js', () => ({ createWorkerServer }))

import { runWorkerEntry } from '../../../src/runtime/worker/worker-entry'

describe('worker entry lifecycle', () => {
  it('does not install a Runtime-specific close policy', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      // 控制面关闭后进程显式退出，这里用异常中断调用栈并带回退出码。
      throw new Error(`exit:${code ?? ''}`)
    })
    try {
      await expect(
        runWorkerEntry([
          '--session-id',
          '335153',
          '--daemon-url',
          'http://127.0.0.1:9628',
          '--worker-instance-id',
          'worker-1',
        ]),
      ).rejects.toThrow('exit:0')

      const options = createWorkerServer.mock.calls[0]?.[0] as Record<string, unknown>
      expect(options).not.toHaveProperty('onClosed')
      // 控制面已关闭就没有别的工作：必须显式退出，别让残留 socket 把进程拖到空闲超时。
      expect(exit).toHaveBeenCalledWith(0)
    } finally {
      exit.mockRestore()
    }
  })
})
