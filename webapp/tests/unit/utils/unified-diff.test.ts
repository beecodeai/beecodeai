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

  it('多文件短 diff 的第二个文件段头仍是 meta', () => {
    const lines = parseUnifiedDiff(
      [
        '--- a/x',
        '+++ b/x',
        '-old x',
        '+new x',
        'diff --git a/y b/y',
        '--- a/y',
        '+++ b/y',
        '-old y',
        '+new y',
      ].join('\n'),
    )
    expect(lines.map((line) => line.type)).toEqual([
      'meta',
      'meta',
      'removed',
      'added',
      'meta',
      'meta',
      'meta',
      'removed',
      'added',
    ])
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
      // 第一次配对：deadline 内，正常计算。
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      // 第二次配对前已超过 deadline，停止。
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

  it('50KB 全不同行：分词后剩余预算生效，整体不超过 150ms', () => {
    const oldText = '变更前内容'.repeat(10000)
    const newText = '修改后内容'.repeat(10000)
    const started = performance.now()
    const lines = parseUnifiedDiff([`-${oldText}`, `+${newText}`].join('\n'))
    const elapsed = performance.now() - started
    expect(lines).toHaveLength(2)
    expect(elapsed).toBeLessThan(150)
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
    // 已知限制：没有 Segmenter 时中文按字切，会标成「交提」；这里锁住回退行为，不假装是词级。
    expect(
      added?.segments?.filter((segment) => segment.changed).map((segment) => segment.text),
    ).toEqual(['交提'])
  })
})

describe('parseUnifiedDiff 场景数据集', () => {
  const cases: Array<{ name: string; input: string; types: string[]; texts?: string[] }> = [
    {
      name: 'CRLF 不留下 \\r，增删行正常',
      input: '--- a/x\r\n+++ b/x\r\n-old\r\n+new\r\n',
      types: ['meta', 'meta', 'removed', 'added'],
      texts: ['--- a/x', '+++ b/x', 'old', 'new'],
    },
    {
      name: 'hunk 头省略 count 按 1 处理',
      input: '@@ -1 +1 @@\n-a\n+b',
      types: ['hunk', 'removed', 'added'],
    },
    {
      name: 'hunk 头 count 为 0 时只收新增行',
      input: '@@ -0,0 +1,2 @@\n+a\n+b',
      types: ['hunk', 'added', 'added'],
    },
    {
      name: 'hunk 内带空格 marker 的 --- / +++ / @@ / diff --git 是上下文',
      input: '@@ -1,4 +1,4 @@\n ---\n +++\n @@\n diff --git a/x b/x',
      types: ['hunk', 'context', 'context', 'context', 'context'],
      texts: ['@@ -1,4 +1,4 @@', '---', '+++', '@@', 'diff --git a/x b/x'],
    },
    {
      name: '文件头与 binary 头是 meta，载荷行降级为 text',
      input: [
        'diff --git a/x b/y',
        'index 111..222 100644',
        'new file mode 100644',
        'deleted file mode 100644',
        'old mode 100644',
        'new mode 100755',
        'similarity index 100%',
        'rename from x',
        'rename to y',
        'copy from x',
        'copy to z',
        'Binary files a/x and b/z differ',
        'GIT binary patch',
        'literal 12',
      ].join('\n'),
      types: [
        'meta',
        'meta',
        'meta',
        'meta',
        'meta',
        'meta',
        'meta',
        'meta',
        'meta',
        'meta',
        'meta',
        'meta',
        'meta',
        'text',
      ],
    },
    {
      name: '短 diff 的 # 注释在文件头前，头仍是 meta',
      input: ['# note', '--- old', '+++ new', '-- a', '++ b'].join('\n'),
      types: ['text', 'meta', 'meta', 'removed', 'added'],
      texts: ['# note', '--- old', '+++ new', '- a', '+ b'],
    },
    {
      name: '短 diff 首行是 -- old 时按删除行处理',
      input: ['-- old', '++ new'].join('\n'),
      types: ['removed', 'added'],
      texts: ['- old', '+ new'],
    },
    {
      name: 'hunk 内 raw # 退出 hunk，后续单列 -/+ 降级为 text',
      input: ['@@ -1,1 +1,1 @@', '# note', '-a', '+b'].join('\n'),
      types: ['hunk', 'text', 'text', 'text'],
    },
    {
      name: 'hunk 内带空格 marker 的 # 是上下文，不退出 hunk',
      input: ['@@ -1,1 +1,1 @@', ' # note'].join('\n'),
      types: ['hunk', 'context'],
      texts: ['@@ -1,1 +1,1 @@', '# note'],
    },
    {
      name: '短 diff 前导空格的 # 注释是 text',
      input: ['  # note', '--- old', '+++ new'].join('\n'),
      types: ['text', 'meta', 'meta'],
      texts: ['  # note', '--- old', '+++ new'],
    },
    {
      name: 'combined diff（diff --cc）整段降级，不按单列配对',
      input: [
        'diff --cc a/x',
        'index 111,222..333',
        '--- a/x',
        '+++ b/x',
        '@@@ -1,1 -1,1 +1,1 @@@',
        '- a',
        '+ b',
        '  c',
      ].join('\n'),
      types: ['meta', 'text', 'meta', 'meta', 'text', 'text', 'text', 'text'],
    },
    {
      name: 'combined diff 在下一个 diff --git 结束，后续正常解析',
      input: [
        'diff --cc a/x',
        '@@@ -1,1 -1,1 +1,1 @@@',
        '- a',
        '+ b',
        'diff --git a/y b/y',
        '--- a/y',
        '+++ b/y',
        '-a',
        '+b',
      ].join('\n'),
      types: ['meta', 'text', 'text', 'text', 'meta', 'meta', 'meta', 'removed', 'added'],
    },
    {
      name: '从 @@@ 开始的片段按 text 降级，不配单列增删',
      input: ['@@@ -1,1 -1,1 +1,1 @@@', '- a', '+ b'].join('\n'),
      types: ['text', 'text', 'text'],
    },
    {
      name: 'tab/零宽/emoji 不丢字符',
      input: ['-\t旧\u200b😀', '+\t新\u200b😀'].join('\n'),
      types: ['removed', 'added'],
      texts: ['\t旧\u200b😀', '\t新\u200b😀'],
    },
    {
      name: '只有删除时不配对',
      input: ['-a', '-b'].join('\n'),
      types: ['removed', 'removed'],
    },
    {
      name: 'text 行隔断删除/新增配对',
      input: ['-a', '# note', '+b'].join('\n'),
      types: ['removed', 'text', 'added'],
    },
  ]

  for (const item of cases) {
    it(item.name, () => {
      const lines = parseUnifiedDiff(item.input)
      expect(lines.map((line) => line.type)).toEqual(item.types)
      if (item.texts) expect(lines.map((line) => line.text)).toEqual(item.texts)
    })
  }

  it('URL/反引号/emoji 片段能拼回原文，只标变化的字符', () => {
    const lines = parseUnifiedDiff(
      '-链接 https://example.com/a?b=1 `code` 😀\n+链接 https://example.com/a?b=2 `code` 😀',
    )
    segmentsReconstruct(lines)
    const added = lines.find((line) => line.type === 'added')
    expect(
      added?.segments?.filter((segment) => segment.changed).map((segment) => segment.text),
    ).toEqual(['2'])
  })

  it('text 行隔断配对：前一组只配前 N 对，后一组重新配对', () => {
    const lines = parseUnifiedDiff(['-a', '-b', '+c', '# note', '-d', '+e'].join('\n'))
    expect(lines[0]?.segments).toBeDefined()
    expect(lines[1]?.segments).toBeUndefined()
    expect(lines[4]?.segments).toBeDefined()
    expect(lines[5]?.segments).toBeDefined()
  })
})
