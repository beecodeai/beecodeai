import { describe, expect, it, vi } from 'vitest'
import { TaskModule } from '../../../../src/lib/sdk/modules/task.js'

function http(post: ReturnType<typeof vi.fn>) {
  return { post, resolveFileAccessPaths: (paths: unknown) => paths } as never
}

describe('TaskModule.setParent', () => {
  it('posts the central setParent contract unchanged', async () => {
    const post = vi.fn().mockResolvedValue({ id: 3, parentTaskId: 5 })
    const task = new TaskModule(http(post))
    const result = await task.setParent({ id: 3, parentTaskId: 5 })
    expect(post).toHaveBeenCalledWith('task/setParent', { id: 3, parentTaskId: 5 })
    expect(result).toEqual({ id: 3, parentTaskId: 5 })
  })

  it('passes null to detach the parent', async () => {
    const post = vi.fn().mockResolvedValue({ id: 3, parentTaskId: null })
    const task = new TaskModule(http(post))
    await task.setParent({ id: 3, parentTaskId: null })
    expect(post).toHaveBeenCalledWith('task/setParent', { id: 3, parentTaskId: null })
  })
})
