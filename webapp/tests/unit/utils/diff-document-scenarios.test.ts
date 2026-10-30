import { describe, expect, it } from 'vitest'
import { parseDiffDocument } from '@/utils/diff-document'

const lines = (...items: string[]) => items.join('\n')

describe('parseDiffDocument 场景', () => {
  it('多文件：每个 diff --git 独立解析，路径/hunk 不串', () => {
    const doc = parseDiffDocument(
      lines(
        'diff --git a/a.ts b/a.ts',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1,1 +1,1 @@',
        '-a',
        '+b',
        'diff --git a/c.ts b/c.ts',
        '--- a/c.ts',
        '+++ b/c.ts',
        '@@ -1,1 +1,1 @@',
        '-c',
        '+d',
      ),
    )
    expect(doc.files).toHaveLength(2)
    expect(doc.files.map((file) => file.newPath)).toEqual(['a.ts', 'c.ts'])
    expect(
      doc.files.every((file) => file.blocks.filter((b) => b.type === 'hunk').length === 1),
    ).toBe(true)
  })

  it('rename / binary / mode-only 的文件摘要字段', () => {
    const rename = parseDiffDocument(
      lines(
        'diff --git a/old.ts b/new.ts',
        'similarity index 100%',
        'rename from old.ts',
        'rename to new.ts',
      ),
    ).files[0]!
    expect(rename.change).toBe('renamed')
    expect(rename.oldPath).toBe('old.ts')
    expect(rename.newPath).toBe('new.ts')

    const binary = parseDiffDocument(
      lines(
        'diff --git a/img.png b/img.png',
        'new file mode 100644',
        'index 0000000..1111111',
        'Binary files /dev/null and b/img.png differ',
      ),
    ).files[0]!
    expect(binary.isBinary).toBe(true)
    expect(binary.change).toBe('added')
    expect(binary.oldPath).toBeNull()
    expect(binary.newPath).toBe('img.png')

    const mode = parseDiffDocument(
      lines('diff --git a/run.sh b/run.sh', 'old mode 100644', 'new mode 100755'),
    ).files[0]!
    expect(mode.change).toBe('modified')
    expect(mode.oldMode).toBe('100644')
    expect(mode.newMode).toBe('100755')
  })

  it('format-patch 前言进 preamble，后面的 diff 正常解析', () => {
    const doc = parseDiffDocument(
      lines(
        'From 1234567 Mon Sep 17 00:00:00 2001',
        'From: A <a@example.com>',
        'Subject: [PATCH] fix',
        '',
        '---',
        ' a.ts | 2 +-',
        ' 1 file changed, 1 insertion(+), 1 deletion(-)',
        '',
        'diff --git a/a.ts b/a.ts',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1,1 +1,1 @@',
        '-a',
        '+b',
        '-- ',
        '2.43.0',
      ),
    )
    expect(doc.preamble[0]).toMatchObject({
      type: 'raw',
      text: 'From 1234567 Mon Sep 17 00:00:00 2001',
    })
    expect(doc.files).toHaveLength(1)
    expect(doc.files[0]?.newPath).toBe('a.ts')
  })

  it('计数异常：parse-error、hunk 保留、行号不可信', () => {
    const doc = parseDiffDocument(
      lines('diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1,3 +1,3 @@', '-a', '+b'),
    )
    expect(doc.degraded).toBe('parse-error')
    const hunk = doc.files[0]?.blocks.find((block) => block.type === 'hunk')
    expect(hunk).toMatchObject({ oldStart: 1, oldCount: 3, newStart: 1, newCount: 3 })
    expect(hunk?.type === 'hunk' ? hunk.lineNumbersKnown : true).toBe(false)
  })

  it('hunk 内以 +++/--- 开头的内容行按增删处理，不当作文件头', () => {
    const doc = parseDiffDocument(
      lines('--- a/x', '+++ b/x', '@@ -1,1 +1,1 @@', '--- old', '+++ new'),
    )
    const hunk = doc.files[0]?.blocks.find((block) => block.type === 'hunk')
    const entries = hunk?.type === 'hunk' ? hunk.entries : []
    expect(entries[0]).toMatchObject({ kind: 'removed', text: '-- old' })
    expect(entries[1]).toMatchObject({ kind: 'added', text: '++ new' })
  })

  it('BOM/CRLF 归一，首行不带 BOM/CR', () => {
    const doc = parseDiffDocument(
      '\uFEFFdiff --git a/a.ts b/a.ts\r\n--- a/a.ts\r\n+++ b/a.ts\r\n@@ -1,1 +1,1 @@\r\n-a\r\n+b\r\n',
    )
    expect(doc.raw.startsWith('diff --git')).toBe(true)
    expect(doc.raw).not.toContain('\r')
    expect(doc.files[0]?.newPath).toBe('a.ts')
  })

  it('combined 后接普通 diff：combined 文件全 R，普通文件仍解析', () => {
    const doc = parseDiffDocument(
      lines(
        'diff --cc a/x',
        '@@@ -1,1 -1,1 +1,1 @@@',
        '- a',
        '+ b',
        'diff --git a/c.ts b/c.ts',
        '--- a/c.ts',
        '+++ b/c.ts',
        '@@ -1,1 +1,1 @@',
        '-c',
        '+d',
      ),
    )
    expect(doc.degraded).toBe('combined')
    expect(doc.files).toHaveLength(2)
    expect(doc.files[0]?.blocks.every((block) => block.type === 'raw')).toBe(true)
    expect(doc.files[1]?.newPath).toBe('c.ts')
  })
})
