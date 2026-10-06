import { describe, expect, it } from 'vitest'
import { buildMarkdownImageGallery } from '@/components/attachment-preview/image-gallery'

describe('buildMarkdownImageGallery', () => {
  it('collects images in document order with prefix keys', () => {
    const attachment = 'mention://attachment/20260909/11111111-1111-4111-8111-111111111111.png'
    const markdown = `![第一张](https://example.com/first.png)\n\n![第二张](${attachment})`

    expect(buildMarkdownImageGallery(markdown, 'doc')).toEqual([
      expect.objectContaining({
        kind: 'image',
        galleryKey: 'doc:0',
        url: 'https://example.com/first.png',
        alt: '第一张',
      }),
      expect.objectContaining({
        kind: 'image',
        galleryKey: expect.stringMatching(/^doc:/),
        url: attachment,
        attachmentSrc: attachment,
        filename: '第二张.png',
      }),
    ])
  })

  it('carries the access-path map used to resolve file resources', () => {
    const attachment = 'mention://attachment/20260909/11111111-1111-4111-8111-111111111111.png'
    const fileAccessPaths = { [attachment]: 'https://server.test/second.png' }

    expect(buildMarkdownImageGallery(`![图](${attachment})`, 'doc', fileAccessPaths)[0]).toEqual(
      expect.objectContaining({ attachmentSrc: attachment, fileAccessPaths }),
    )
  })

  it('ignores image-like text in code and ordinary file links', () => {
    const markdown =
      '`![内联代码](https://example.com/code.png)`\n\n```md\n![代码块](https://example.com/fenced.png)\n```\n\n[普通链接](https://example.com/file.png)'

    expect(buildMarkdownImageGallery(markdown, 'doc')).toEqual([])
  })

  it('returns no images for empty content', () => {
    expect(buildMarkdownImageGallery('', 'doc')).toEqual([])
  })
})
