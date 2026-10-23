import { describe, expect, it, vi } from 'vitest'
import {
  buildFileResourceUrl,
  getFileResourceUrl,
  isFileResourceUrl,
  resolveFileResourceSrc,
  withExtensionFallback,
} from '@/utils/file-resource-url'

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      createAccessUrl: (ref: string) => ({
        accessPath: ref.startsWith('mention://workfile/')
          ? 'https://server.test/api/workfile/12/345.png?accessToken=session.signature'
          : 'https://server.test/api/attachment/1.bin?accessToken=session.signature',
      }),
    },
  }),
}))

describe('file resource URLs', () => {
  it('uses a response access URL and preserves its token while adding display options', () => {
    const ref = 'mention://workfile/12/345.png'
    const paths = {
      [ref]: 'https://server.test/api/workfile/12/345.png?accessToken=session.signature',
    }
    expect(isFileResourceUrl(ref)).toBe(true)
    expect(buildFileResourceUrl(ref)).toBe(ref)
    expect(resolveFileResourceSrc(ref)).toBe(ref)
    expect(buildFileResourceUrl(ref, { filename: '截图.png' }, paths)).toBe(
      'https://server.test/api/workfile/12/345.png?accessToken=session.signature&name=%E6%88%AA%E5%9B%BE.png',
    )
    expect(buildFileResourceUrl(ref, { filename: '截图.png', download: true }, paths)).toBe(
      'https://server.test/api/workfile/12/345.png?accessToken=session.signature&name=%E6%88%AA%E5%9B%BE.png&download=1',
    )
    expect(buildFileResourceUrl(ref, { download: true }, paths)).toBe(
      'https://server.test/api/workfile/12/345.png?accessToken=session.signature&download=1',
    )
  })

  it('keeps canonical refs unresolved and leaves ordinary URLs unchanged', () => {
    const attachment = 'mention://attachment/2.bin'
    expect(buildFileResourceUrl(attachment)).toBe(attachment)
    expect(isFileResourceUrl('https://files.example.test/a')).toBe(false)
    expect(buildFileResourceUrl('https://files.example.test/a')).toBe(
      'https://files.example.test/a',
    )
  })

  it('requests a fresh access URL when the response has no mapping', async () => {
    const ref = 'mention://workfile/12/345.png'
    await expect(getFileResourceUrl(ref, { filename: '截图.png', download: true })).resolves.toBe(
      'https://server.test/api/workfile/12/345.png?accessToken=session.signature&name=%E6%88%AA%E5%9B%BE.png&download=1',
    )
  })

  it('uses the Markdown label with the canonical ref extension and leaves empty names to Server fallback', () => {
    // bin 是“没有可用扩展名”的存储占位，不再拼给用户；大小写不敏感
    expect(withExtensionFallback('报告', 'mention://attachment/2.bin')).toBe('报告')
    expect(withExtensionFallback('Dockerfile', 'mention://attachment/2.bin')).toBe('Dockerfile')
    expect(withExtensionFallback('.env', 'mention://attachment/2.bin')).toBe('.env')
    expect(withExtensionFallback('file.bin', 'mention://attachment/2.bin')).toBe('file.bin')
    expect(withExtensionFallback('Dockerfile', 'mention://attachment/2.BIN')).toBe('Dockerfile')
    expect(withExtensionFallback('Dockerfile', 'mention://workfile/12/345.bin')).toBe('Dockerfile')
    expect(withExtensionFallback('run.bat', 'mention://workfile/12/345.bat')).toBe('run.bat')
    expect(withExtensionFallback('run.bat', 'mention://workfile/12/345.bin')).toBe('run.bat')
    expect(withExtensionFallback('sshd_config', 'mention://attachment/2.bin')).toBe('sshd_config')
    expect(withExtensionFallback('.bash_profile', 'mention://workfile/12/345.bin')).toBe(
      '.bash_profile',
    )
    expect(withExtensionFallback('my_file_name.pdf', 'mention://attachment/3.pdf')).toBe(
      'my_file_name.pdf',
    )
    expect(withExtensionFallback('报告.txt', 'mention://workfile/12/345.md')).toBe('报告.md')
    expect(withExtensionFallback('archive.tar.gz', 'mention://workfile/12/345.gz')).toBe(
      'archive.tar.gz',
    )
    expect(withExtensionFallback('', 'mention://workfile/12/345.md')).toBe('')
  })
})
