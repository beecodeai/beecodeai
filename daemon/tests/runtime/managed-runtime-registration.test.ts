import { describe, expect, it, vi } from 'vitest'
import { MANAGED_RUNTIME_TYPES } from '../../src/runtime/managed-runtime-manifest'
import {
  registerManagedRuntimeMetadata,
  resolveManagedRuntimeVersion,
} from '../../src/runtime/managed-runtime-registration'

describe('registerManagedRuntimeMetadata', () => {
  it('registers metadata for every manifest runtime', () => {
    const registerManaged = vi.fn()

    registerManagedRuntimeMetadata({ registerManaged } as never)

    expect(registerManaged.mock.calls.map(([runtimeType]) => runtimeType)).toEqual(
      MANAGED_RUNTIME_TYPES,
    )
  })

  it('continues registering other runtimes after one registration fails', () => {
    const registerManaged = vi.fn((runtimeType: string) => {
      if (runtimeType === 'codex') throw new Error('duplicate codex')
    })
    const warn = vi.fn()

    registerManagedRuntimeMetadata({ registerManaged } as never, { info: vi.fn(), warn })

    expect(registerManaged).toHaveBeenCalledTimes(MANAGED_RUNTIME_TYPES.length)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('codex'), expect.any(Error))
  })

  it('returns null when a requested Runtime version cannot be loaded', async () => {
    await expect(resolveManagedRuntimeVersion('pi', async () => '1.2.3')).resolves.toBe('1.2.3')
    await expect(
      resolveManagedRuntimeVersion('pi', async () => {
        throw new Error('missing')
      }),
    ).resolves.toBeNull()
  })
})
