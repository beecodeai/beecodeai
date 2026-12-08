import { describe, expect, it } from 'vitest'
import {
  buildMarkdownReference,
  escapeMarkdownLinkText,
  withMarkdownReference,
} from '../../src/cli/markdown-reference'

describe('markdown reference', () => {
  it('builds a plain link for non-image files', () => {
    expect(
      buildMarkdownReference(
        'mention://attachment/17736.md',
        '验收报告.md',
        'text/markdown; charset=utf-8',
      ),
    ).toBe('[验收报告.md](mention://attachment/17736.md)')
  })

  it('builds an image reference for image media types', () => {
    expect(buildMarkdownReference('mention://workfile/12/345.png', '改后.png', 'image/png')).toBe(
      '![改后.png](mention://workfile/12/345.png)',
    )
  })

  it('treats a missing mediaType as a plain link (old Server)', () => {
    expect(buildMarkdownReference('mention://attachment/1.md', 'a.md', undefined)).toBe(
      '[a.md](mention://attachment/1.md)',
    )
  })

  it('honours an explicit form over the media type', () => {
    expect(
      buildMarkdownReference('mention://attachment/1.png', 'shot.png', 'image/png', 'link'),
    ).toBe('[shot.png](mention://attachment/1.png)')
    expect(
      buildMarkdownReference('mention://attachment/1.md', 'a.md', 'text/markdown', 'image'),
    ).toBe('![a.md](mention://attachment/1.md)')
  })

  it('escapes only characters that break the link text', () => {
    expect(escapeMarkdownLinkText('a[b]\\c].md')).toBe('a\\[b\\]\\\\c\\].md')
    expect(buildMarkdownReference('mention://workfile/1/2.png', 'shot[1].png', 'image/png')).toBe(
      '![shot\\[1\\].png](mention://workfile/1/2.png)',
    )
  })

  it('adds markdownRef to CLI output without dropping existing fields', () => {
    expect(
      withMarkdownReference(
        {
          attachmentRef: 'mention://attachment/1.md',
          filename: 'a.md',
          mediaType: 'text/markdown; charset=utf-8',
        },
        'attachmentRef',
      ),
    ).toEqual({
      attachmentRef: 'mention://attachment/1.md',
      filename: 'a.md',
      mediaType: 'text/markdown; charset=utf-8',
      markdownRef: '[a.md](mention://attachment/1.md)',
    })
  })

  it('leaves the result untouched when fields are missing', () => {
    const result = { attachmentRef: 'mention://attachment/1.md' }
    expect(withMarkdownReference(result, 'attachmentRef')).toBe(result)
    expect(withMarkdownReference({ filename: 'a.md' }, 'workfileRef')).toEqual({ filename: 'a.md' })
  })
})
