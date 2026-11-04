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

  it('计数异常：不判失败，按片段头声明的行号与范围渲染', () => {
    const doc = parseDiffDocument(
      lines('diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1,3 +1,3 @@', '-a', '+b'),
    )
    expect(doc.degraded).toBe('none')
    const hunk = doc.files[0]?.blocks.find((block) => block.type === 'hunk')
    expect(hunk).toMatchObject({
      oldStart: 1,
      oldCount: 3,
      newStart: 1,
      newCount: 3,
      lineNumbersKnown: true,
    })
    const entries = hunk?.type === 'hunk' ? hunk.entries : []
    expect(entries[0]).toMatchObject({ kind: 'removed', oldLine: 1 })
    expect(entries[1]).toMatchObject({ kind: 'added', newLine: 1 })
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

  it('多文件短 diff（无 diff --git）：按文件头切段，行号可信', () => {
    const doc = parseDiffDocument(
      lines(
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1,1 +1,1 @@',
        '-a',
        '+b',
        '--- a/c.ts',
        '+++ b/c.ts',
        '@@ -5,1 +5,1 @@',
        '-c',
        '+d',
      ),
    )
    expect(doc.degraded).toBe('none')
    expect(doc.files.map((file) => file.newPath)).toEqual(['a.ts', 'c.ts'])
    const hunks = doc.files.map((file) => file.blocks.filter((block) => block.type === 'hunk'))
    expect(hunks.map((items) => items.length)).toEqual([1, 1])
    expect(hunks.every((items) => items.every((hunk) => hunk.lineNumbersKnown))).toBe(true)
  })

  it('多文件 + 手写片段头：文件分开、片段分组、不显示行号、不泄漏文件头', () => {
    const doc = parseDiffDocument(
      lines(
        '--- a/a.yml',
        '+++ b/a.yml',
        '@@ section one',
        '     k: 1',
        '+    k2: 2',
        '--- a/b.sh',
        '+++ b/b.sh',
        '@@ section two',
        '     x: 1',
        '+y=2',
      ),
    )
    expect(doc.degraded).toBe('none')
    expect(doc.files.map((file) => file.newPath)).toEqual(['a.yml', 'b.sh'])
    for (const file of doc.files) {
      for (const block of file.blocks) {
        if (block.type !== 'hunk') continue
        expect(block.lineNumbersKnown).toBe(false)
        expect(block.section.startsWith('section')).toBe(true)
        const leaked = block.entries.filter(
          (entry) => entry.type === 'line' && /^(--- |\+\+\+ |diff --git )/.test(entry.raw),
        )
        expect(leaked).toEqual([])
        expect(
          block.entries.every((entry) => entry.type !== 'line' || entry.oldLine === undefined),
        ).toBe(true)
      }
    }
  })

  it('片段内空行丢了行首空格：按声明行数补成上下文行', () => {
    const doc = parseDiffDocument(
      lines('--- a/x', '+++ b/x', '@@ -1,3 +1,3 @@', ' a', '', '-b', '+c'),
    )
    const hunk = doc.files[0]?.blocks.find((block) => block.type === 'hunk')
    expect(doc.degraded).toBe('none')
    expect(hunk?.type === 'hunk' ? hunk.lineNumbersKnown : false).toBe(true)
    const entries = hunk?.type === 'hunk' ? hunk.entries : []
    expect(entries.map((entry) => entry.type)).toEqual(['line', 'line', 'line', 'line'])
    expect(entries[1]).toMatchObject({ kind: 'context', text: '', oldLine: 2, newLine: 2 })
  })

  it('内容比声明多：照内容渲染，行号连续', () => {
    const doc = parseDiffDocument(
      lines('--- a/x', '+++ b/x', '@@ -1,1 +1,1 @@', ' context', '-x', '+y', '+z'),
    )
    const hunk = doc.files[0]?.blocks.find((block) => block.type === 'hunk')
    expect(doc.degraded).toBe('none')
    const added = (hunk?.type === 'hunk' ? hunk.entries : []).filter(
      (entry) => entry.type === 'line' && entry.kind === 'added',
    )
    // 上下文行占了 newLine 1，两条新增接在后面
    expect(added.map((entry) => (entry.type === 'line' ? entry.newLine : undefined))).toEqual([
      2, 3,
    ])
  })

  it('只有文件头没有片段（mode-only）：不判失败', () => {
    const doc = parseDiffDocument(
      lines('diff --git a/run.sh b/run.sh', 'old mode 100644', 'new mode 100755'),
    )
    expect(doc.degraded).toBe('none')
    expect(doc.files).toHaveLength(1)
    expect(doc.files[0]?.change).toBe('modified')
    expect(doc.files[0]?.blocks.some((block) => block.type === 'hunk')).toBe(false)
  })
})
