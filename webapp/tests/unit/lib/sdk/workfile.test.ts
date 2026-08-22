import { describe, expect, it, vi } from 'vitest'
import { parseWorkfileRef, WorkfileModule } from '@/lib/sdk/modules/workfile.js'

describe('Workfile module', () => {
  it('builds and reads the canonical live relay URL', async () => {
    const response = new Response('current')
    const request = vi.fn().mockResolvedValue(response)
    const url = vi.fn((method: string) => `https://server.test/api/${method}`)
    const workfile = new WorkfileModule({ request, url } as never)
    const ref = 'mention://workfile/12/345.md'

    expect(workfile.downloadUrl(ref)).toBe('https://server.test/api/workfile/12/345.md')
    await expect(workfile.read(ref)).resolves.toBe(response)
    expect(request).toHaveBeenCalledWith('workfile/12/345.md', new URLSearchParams(), undefined)
  })

  it.each([
    'mention://workfile/0/1.txt',
    'mention://workfile/1/0.txt',
    'mention://workfile/1/2.MD',
    'mention://workfile/1/2.tar.gz',
    'mention://attachment/20260822/file.txt',
  ])('rejects non-canonical ref %s', (value) => {
    expect(() => parseWorkfileRef(value)).toThrow('Invalid canonical Workfile contentRef')
  })
})
