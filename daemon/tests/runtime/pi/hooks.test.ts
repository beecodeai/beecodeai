import { describe, expect, it, vi } from 'vitest'
import { buildImageReadGuardExtension } from '../../../src/runtime/pi/hooks'

describe('Pi image-read guard inline extension', () => {
  it('does not install a guard for a vision-capable model', () => {
    expect(buildImageReadGuardExtension('claude-opus-4-8')).toBeUndefined()
  })

  it('blocks image reads for no-vision models without creating an external file', () => {
    const guard = buildImageReadGuardExtension('deepseek-v4-pro')
    expect(guard).toMatchObject({ name: 'beecodeai-image-read-guard' })

    const on = vi.fn()
    guard!.factory({ on } as never)
    expect(on).toHaveBeenCalledWith('tool_call', expect.any(Function))
    const handler = on.mock.calls[0]![1] as (event: unknown) => unknown

    expect(handler({ toolName: 'read', input: { path: '/work/screenshot.PNG' } })).toEqual({
      block: true,
      reason:
        'This model does not support visual understanding and cannot read image files. Blocked: /work/screenshot.PNG',
    })
    expect(handler({ toolName: 'read', input: { path: '/work/readme.md' } })).toBeUndefined()
    expect(handler({ toolName: 'bash', input: { path: '/work/screenshot.png' } })).toBeUndefined()
  })
})
