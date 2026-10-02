import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import '../../src/zod-locale.js'

describe('zod-locale', () => {
  it('Zod 校验提示为中文', () => {
    const result = z.object({ name: z.string().min(1) }).safeParse({ name: '' })
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.issues[0]?.message).toMatch(/[\u4e00-\u9fff]/)
  })
})
