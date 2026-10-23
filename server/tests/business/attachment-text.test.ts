import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ATTACHMENT_SEARCH_TEXT_MAX_BYTES,
  isIndexableAttachment,
  readAttachmentText,
} from '../../src/search/attachment-text.js'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'attachment-text-'))
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

function sample(name: string, content: string | Buffer): string {
  const path = join(root, name)
  writeFileSync(path, content)
  return path
}

describe('attachment search text', () => {
  it('indexes only Markdown filenames', () => {
    for (const filename of ['note.md', 'note.markdown', 'note.mkd', 'NOTE.MD'])
      expect(isIndexableAttachment(filename), filename).toBe(true)
    for (const filename of ['note.txt', 'note.pdf', 'note.png', 'note.html', 'README', 'note.mdx'])
      expect(isIndexableAttachment(filename), filename).toBe(false)
  })

  it('does not open files for non-indexable attachments', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(await readAttachmentText('note.txt', join(root, 'missing.txt'))).toBeNull()
    expect(log).not.toHaveBeenCalled()
  })

  it('decodes UTF-8 Markdown and strips BOM and surrounding whitespace', async () => {
    const path = sample('note.md', '\uFEFF# 标题\r\n\r\n正文\n')
    await expect(readAttachmentText('note.md', path)).resolves.toBe('# 标题\r\n\r\n正文')
  })

  it('returns null for binary, empty, and whitespace-only files', async () => {
    const binary = sample('binary.md', Buffer.from([0x61, 0x00, 0x62]))
    const empty = sample('empty.md', '')
    const blank = sample('blank.md', '   \n\t')
    await expect(readAttachmentText('binary.md', binary)).resolves.toBeNull()
    await expect(readAttachmentText('empty.md', empty)).resolves.toBeNull()
    await expect(readAttachmentText('blank.md', blank)).resolves.toBeNull()
  })

  it('returns null and logs when the file is missing or unreadable', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(readAttachmentText('missing.md', join(root, 'missing.md'), 7)).resolves.toBeNull()
    expect(log).toHaveBeenCalledWith('[search] attachment text unreadable', {
      attachmentId: 7,
      filename: 'missing.md',
      code: 'ENOENT',
    })

    const dir = join(root, 'dir.md')
    mkdirSync(dir)
    await expect(readAttachmentText('dir.md', dir, 8)).resolves.toBeNull()
    expect(log).toHaveBeenCalledWith('[search] attachment text unreadable', {
      attachmentId: 8,
      filename: 'dir.md',
      code: 'EISDIR',
    })
  })

  it('truncates by bytes and drops a partial trailing character', async () => {
    const chinese = sample(
      'chinese.md',
      Buffer.concat([
        Buffer.alloc(ATTACHMENT_SEARCH_TEXT_MAX_BYTES - 1, 0x61),
        Buffer.from('你'),
        Buffer.from('尾'),
      ]),
    )
    const chineseText = await readAttachmentText('chinese.md', chinese)
    expect(chineseText).toBe('a'.repeat(ATTACHMENT_SEARCH_TEXT_MAX_BYTES - 1))
    expect(chineseText?.includes('\uFFFD')).toBe(false)

    const emoji = sample(
      'emoji.md',
      Buffer.concat([
        Buffer.alloc(ATTACHMENT_SEARCH_TEXT_MAX_BYTES - 2, 0x61),
        Buffer.from('😀'),
        Buffer.from('x'),
      ]),
    )
    const emojiText = await readAttachmentText('emoji.md', emoji)
    expect(emojiText).toBe('a'.repeat(ATTACHMENT_SEARCH_TEXT_MAX_BYTES - 2))
    expect(emojiText?.includes('\uFFFD')).toBe(false)

    const oversized = sample(
      'oversized.md',
      Buffer.concat([Buffer.alloc(ATTACHMENT_SEARCH_TEXT_MAX_BYTES, 0x61), Buffer.from('tail')]),
    )
    await expect(readAttachmentText('oversized.md', oversized)).resolves.toBe(
      'a'.repeat(ATTACHMENT_SEARCH_TEXT_MAX_BYTES),
    )
  })
})
