import { afterEach, describe, expect, it, vi } from 'vitest'

import { safeEncode } from '@/components/tasks/canvas-to-jpeg.js'

/** 只钉一件事：编码失败不许静默——必须打日志并返回 null，不把异常抛给调用方。 */
describe('safeEncode', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('toDataURL 抛错时打一条日志并返回 null', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const canvas = {
      toDataURL: () => {
        throw new Error('SecurityError: 画布已被跨域图污染')
      },
    } as unknown as HTMLCanvasElement

    await expect(safeEncode(canvas)).resolves.toBeNull()
    expect(errorSpy).toHaveBeenCalledTimes(1)
  })
})
