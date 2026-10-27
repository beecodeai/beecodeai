import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseUnifiedDiff, type UnifiedDiffLine } from '@/utils/unified-diff'

function segmentsReconstruct(lines: UnifiedDiffLine[]): void {
  for (const line of lines) {
    if (!line.segments?.length) continue
    expect(line.segments.map((segment) => segment.text).join('')).toBe(line.text)
  }
}

describe('parseUnifiedDiff 行分类', () => {
  it('解析标准 diff 的文件头、hunk、上下文和增删行', () => {
    const lines = parseUnifiedDiff(
      [
        'diff --git a/a.ts b/a.ts',
        'index 111..222 100644',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1,3 +1,3 @@',
        ' const a = 1',
        '-const b = 2',
        '+const b = 3',
        ' const c = 4',
      ].join('\n'),
    )

    expect(lines.map((line) => line.type)).toEqual([
      'meta',
      'meta',
      'meta',
      'meta',
      'hunk',
      'context',
      'removed',
      'added',
      'context',
    ])
    expect(lines[6]?.text).toBe('const b = 2')
    expect(lines[7]?.text).toBe('const b = 3')
    const removedChanged = lines[6]?.segments?.filter((segment) => segment.changed) ?? []
    const addedChanged = lines[7]?.segments?.filter((segment) => segment.changed) ?? []
    expect(removedChanged.map((segment) => segment.text)).toEqual(['2'])
    expect(addedChanged.map((segment) => segment.text)).toEqual(['3'])
    segmentsReconstruct(lines)
  })

  it('中文按词切，不把「提交」切成「交提」', () => {
    const lines = parseUnifiedDiff('-（提案）\n+（提交提案）')
    const removed = lines.find((line) => line.type === 'removed')
    const added = lines.find((line) => line.type === 'added')
    expect(removed?.text).toBe('（提案）')
    expect(added?.text).toBe('（提交提案）')
    const addedChanged = added?.segments?.filter((segment) => segment.changed) ?? []
    expect(addedChanged.map((segment) => segment.text)).toEqual(['提交'])
    expect(addedChanged.map((segment) => segment.text)).not.toContain('交提')
    segmentsReconstruct(lines)
  })

  it('hunk 内以 --- / +++ 开头的内容行按删除/新增处理', () => {
    const lines = parseUnifiedDiff(
      ['--- a/x', '+++ b/x', '@@ -1,1 +1,1 @@', '--- old', '+++ new'].join('\n'),
    )
    expect(lines.map((line) => line.type)).toEqual(['meta', 'meta', 'hunk', 'removed', 'added'])
    expect(lines[3]?.text).toBe('-- old')
    expect(lines[4]?.text).toBe('++ new')
  })

  it('短 diff 段首的 --- / +++ 是标题/文件头', () => {
    const lines = parseUnifiedDiff('--- old\n+++ new\n context')
    expect(lines.map((line) => line.type)).toEqual(['meta', 'meta', 'context'])
    expect(lines[0]?.text).toBe('--- old')
    expect(lines[1]?.text).toBe('+++ new')
  })

  it('短 diff 出现内容行后，--- / +++ 仍按内容行处理', () => {
    const lines = parseUnifiedDiff(' context\n--- old\n+++ new')
    expect(lines.map((line) => line.type)).toEqual(['context', 'removed', 'added'])
    expect(lines[1]?.text).toBe('-- old')
    expect(lines[2]?.text).toBe('++ new')
  })

  it('负责人文档的 held 输出：标题是 meta，配对不错位', () => {
    const lines = parseUnifiedDiff(
      [
        '--- comment create（status=held）',
        "-hint: '…待上传附件：a.md、b.png（重发时带上同样的 --attach）…'",
        "-attachmentPaths: ['a.md', 'b.png']",
        "+hint: '…待上传附件：a.md=完整提案、b.png（重发时带上同样的 --attach）…'",
        "+attachmentArgs: ['a.md=完整提案', 'b.png']",
      ].join('\n'),
    )
    expect(lines.map((line) => line.type)).toEqual(['meta', 'removed', 'removed', 'added', 'added'])
    const [title, removedHint, removedPaths, addedHint, addedArgs] = lines
    expect(title?.segments).toBeUndefined()
    expect(removedHint?.segments?.some((segment) => segment.changed)).toBe(false)
    expect(
      addedHint?.segments?.filter((segment) => segment.changed).map((segment) => segment.text),
    ).toContain('=完整提案')
    expect(
      removedPaths?.segments?.filter((segment) => segment.changed).map((segment) => segment.text),
    ).toContain('attachmentPaths')
    expect(
      addedArgs?.segments?.filter((segment) => segment.changed).map((segment) => segment.text),
    ).toContain('attachmentArgs')
  })

  it('负责人文档的提示词块：文件头是 meta，评论行正常配对', () => {
    const lines = parseUnifiedDiff(
      [
        '--- daemon/src/services/system-prompt.md:342',
        '-- 评论带附件时用 `comment create --attach <path>`：上传、引用、发布一条命令完成；写文档、写评论正文和这条命令放在同一次 program 里',
        '+- 评论带附件时用 `comment create --attach <path>[=<链接文字>]`：上传、引用、发布一条命令完成；`<链接文字>` 用读者看得懂的名称，不写时用文件名',
      ].join('\n'),
    )
    expect(lines.map((line) => line.type)).toEqual(['meta', 'removed', 'added'])
    expect(lines[0]?.text).toBe('--- daemon/src/services/system-prompt.md:342')
    expect(lines[0]?.segments).toBeUndefined()
    expect(
      lines[2]?.segments?.filter((segment) => segment.changed).map((segment) => segment.text),
    ).toContain('[=<链接文字>]')
  })

  it('多文件 diff 在 hunk 行数用完后识别下一个文件头', () => {
    const lines = parseUnifiedDiff(
      [
        '--- a/x',
        '+++ b/x',
        '@@ -1,1 +1,1 @@',
        '-a',
        '+b',
        '--- a/y',
        '+++ b/y',
        '@@ -1,1 +1,1 @@',
        '-c',
        '+d',
      ].join('\n'),
    )
    expect(lines.filter((line) => line.type === 'meta').map((line) => line.text)).toEqual([
      '--- a/x',
      '+++ b/x',
      '--- a/y',
      '+++ b/y',
    ])
    expect(lines.filter((line) => line.type === 'hunk')).toHaveLength(2)
  })

  it('hunk 间的 # 注释和空行按普通文本显示', () => {
    const lines = parseUnifiedDiff(
      [
        '# 改动 1',
        '@@ -1,1 +1,1 @@',
        '-a',
        '+b',
        '',
        '# 改动 2',
        '@@ -3,1 +3,1 @@',
        '-c',
        '+d',
      ].join('\n'),
    )
    expect(lines.filter((line) => line.type === 'text').map((line) => line.text)).toEqual([
      '# 改动 1',
      '',
      '# 改动 2',
    ])
    expect(lines.filter((line) => line.type === 'hunk')).toHaveLength(2)
  })

  it('hunk 内空行按上下文行处理并消耗行数', () => {
    const lines = parseUnifiedDiff('@@ -1,2 +1,2 @@\n a\n\n')
    const context = lines.filter((line) => line.type === 'context')
    expect(context.map((line) => line.text)).toEqual(['a', ''])
  })

  it('\\ No newline at end of file 是 meta，不消耗 hunk 行数', () => {
    const lines = parseUnifiedDiff(
      ['@@ -1,1 +1,1 @@', '-a', '+b', '\\ No newline at end of file'].join('\n'),
    )
    expect(lines[3]).toEqual({ type: 'meta', text: '\\ No newline at end of file' })
  })

  it('行数写错时不抛错，无法识别的行按普通文本处理', () => {
    const lines = parseUnifiedDiff(['@@ -1,3 +1,3 @@', '-a', '+b', '# 行数不符'].join('\n'))
    expect(lines.map((line) => line.type)).toEqual(['hunk', 'removed', 'added', 'text'])
    expect(lines[3]?.text).toBe('# 行数不符')
  })

  it('删除/新增数量不等时只配对前 N 对', () => {
    const lines = parseUnifiedDiff(['@@ -1,2 +1,1 @@', '-a', '-b', '+c'].join('\n'))
    const removed = lines.filter((line) => line.type === 'removed')
    const added = lines.find((line) => line.type === 'added')
    expect(removed[0]?.segments).toBeDefined()
    expect(removed[1]?.segments).toBeUndefined()
    expect(added?.segments).toBeDefined()
  })

  it('空输入返回空数组', () => {
    expect(parseUnifiedDiff('')).toEqual([])
  })
})

describe('parseUnifiedDiff 行内预算', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('一个 diff 共用一个 deadline，超时后停止后续配对', () => {
    vi.spyOn(performance, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(150)

    const lines = parseUnifiedDiff(
      ['@@ -1,1 +1,1 @@', '-old one', '+new one', '@@ -3,1 +3,1 @@', '-old two', '+new two'].join(
        '\n',
      ),
    )
    const added = lines.filter((line) => line.type === 'added')
    expect(added[0]?.segments).toBeDefined()
    expect(added[1]?.segments).toBeUndefined()
  })
})

describe('parseUnifiedDiff 无 Intl.Segmenter 的回退', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('回退到 diffWordsWithSpace，仍能生成可拼回原文的片段', async () => {
    vi.resetModules()
    vi.stubGlobal('Intl', { ...Intl, Segmenter: undefined })
    const { parseUnifiedDiff: parseWithFallback } = await import('@/utils/unified-diff')
    const lines = parseWithFallback('-（提案）\n+（提交提案）')
    const added = lines.find((line) => line.type === 'added')
    expect(added?.segments).toBeDefined()
    expect(added?.segments?.map((segment) => segment.text).join('')).toBe('（提交提案）')
  })
})
