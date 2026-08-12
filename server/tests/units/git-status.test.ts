import { describe, expect, it } from 'vitest'
import { parseGitStatus } from '../../src/handlers/git-status.js'

describe('parseGitStatus', () => {
  it('parses a normal dirty branch from one porcelain-v2 stream', () => {
    const result = parseGitStatus(
      Buffer.from(
        '# branch.oid abc\0# branch.head main\0' +
          '1 M. N... 100644 100644 100644 a b file.txt\0? untracked\0',
      ),
    )
    expect(result).toEqual({
      status: 'git',
      branch: { kind: 'branch', name: 'main' },
      isClean: false,
      changes: [
        { code: 'M.', path: 'file.txt' },
        { code: '??', path: 'untracked' },
      ],
    })
  })
  it('parses detached, unborn, and renamed paths', () => {
    expect(
      parseGitStatus(Buffer.from('# branch.oid abcdef\0# branch.head (detached)\0')),
    ).toMatchObject({ branch: { kind: 'detached', oid: 'abcdef' } })
    expect(
      parseGitStatus(Buffer.from('# branch.oid (initial)\0# branch.head main\0')),
    ).toMatchObject({ branch: { kind: 'unborn', name: 'main' } })
    expect(
      parseGitStatus(
        Buffer.from(
          '# branch.oid a\0# branch.head main\0' + '2 R. N... 1 1 1 a b R100 new name\0old name\0',
        ),
      ),
    ).toMatchObject({ changes: [{ code: 'R.', path: 'new name', oldPath: 'old name' }] })
  })

  it('parses a clean branch without fabricating changes', () => {
    expect(parseGitStatus(Buffer.from('# branch.oid abcdef\0# branch.head main\0'))).toEqual({
      status: 'git',
      branch: { kind: 'branch', name: 'main' },
      isClean: true,
      changes: [],
    })
  })

  it('parses an unmerged record and preserves non-ASCII paths', () => {
    expect(
      parseGitStatus(
        Buffer.from(
          '# branch.oid abcdef\0# branch.head main\0' +
            'u UU N... 100644 100644 100644 100644 a b c 含 空格 的文件.txt\0',
        ),
      ),
    ).toMatchObject({
      isClean: false,
      changes: [{ code: 'UU', path: '含 空格 的文件.txt' }],
    })
  })

  it('rejects an unknown porcelain-v2 record instead of dropping it', () => {
    expect(() =>
      parseGitStatus(Buffer.from('# branch.oid abcdef\0# branch.head main\0x unknown\0')),
    ).toThrow('Unsupported git status record: x unknown')
  })

  it('rejects a stream without its required NUL record terminator', () => {
    expect(() => parseGitStatus(Buffer.from('# branch.oid abcdef\0# branch.head main'))).toThrow(
      'Git status output was not NUL terminated',
    )
  })
})
