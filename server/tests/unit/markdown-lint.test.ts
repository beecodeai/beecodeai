import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { analyzeDocument, formatMarkdownIssues, lintMarkdown } from '../../src/markdown-lint.js'

const BT = String.fromCharCode(96)
const fence = (lang: string, body: string) =>
  BT.repeat(3) + lang + '\n' + body + '\n' + BT.repeat(3)

function rules(content: string): Promise<string[]> {
  return lintMarkdown(content).then((issues) => issues.map((issue) => issue.message))
}

describe('markdown-lint 规则', () => {
  it('围栏未闭合会报，闭合、引用内、列表内与四反引号不误报', async () => {
    // 吞掉了空行之后的正文才是用户可见的内容丢失。
    expect(await rules('第一段\n\n' + BT.repeat(3) + 'ts\ncode\n\n第二段')).toHaveLength(1)
    expect(await rules(fence('ts', 'code'))).toHaveLength(0)
    expect(await rules('> ' + BT.repeat(3) + 'ts\n> code\n> ' + BT.repeat(3))).toHaveLength(0)
    expect(await rules('- 项\n\n  ' + BT.repeat(3) + 'ts\n  code\n  ' + BT.repeat(3))).toHaveLength(
      0,
    )
    expect(
      await rules(
        BT.repeat(4) + 'md\n' + BT.repeat(3) + 'ts\ncode\n' + BT.repeat(3) + '\n' + BT.repeat(4),
      ),
    ).toHaveLength(0)
    // CRLF 与 BOM
    expect(await rules('\uFEFF' + BT.repeat(3) + 'ts\r\ncode\r\n' + BT.repeat(3))).toHaveLength(0)
  })

  it('Mermaid 语法错误会报并指到图内行，合法图不报', async () => {
    const issues = await lintMarkdown(fence('mermaid', 'flowchart TD\n A[Broken'))
    expect(issues).toHaveLength(1)
    expect(issues[0]?.line).toBe(3)
    expect(await rules(fence('mermaid', 'flowchart TD\n A-->B'))).toHaveLength(0)
    expect(await rules(fence('Mermaid', 'sequenceDiagram\n A->>B: hi'))).toHaveLength(0)
  }, 30_000)

  it('mention 类型与目标格式复用现有解析规则', async () => {
    expect(await rules('[x](mention://file/1)')).toHaveLength(1)
    expect(await rules('[x](mention://agent/abc)')).toHaveLength(1)
    expect(await rules('[x](mention://agent/0)')).toHaveLength(1)
    expect(await rules('[x](mention://agent/9007199254740993)')).toHaveLength(1)
    expect(await rules('[x](mention://taskevent/123)')).toHaveLength(1)
    expect(await rules('[x](mention://taskevent/123/456)')).toHaveLength(0)
    expect(await rules('[x](mention://attachment/abc)')).toHaveLength(1)
    expect(await rules('[x](mention://attachment/123.md)')).toHaveLength(0)
    expect(await rules('[x](mention://workfile/abc/def.md)')).toHaveLength(1)
    expect(await rules('[x](mention://workfile/1/2.md)')).toHaveLength(0)
  })

  it('裸 mention、裸链接、自动链接会报；代码与公式内不误报', async () => {
    expect(await rules('看 mention://task/123 这条')).toHaveLength(1)
    expect(await rules('看 https://example.com 这个')).toHaveLength(1)
    expect(await rules('自动 <https://example.com>')).toHaveLength(1)
    expect(await rules('行内 ' + BT + 'https://example.com' + BT)).toHaveLength(0)
    expect(await rules(fence('ts', '// https://example.com'))).toHaveLength(0)
    expect(await rules('$$ mention://task/1 $$')).toHaveLength(0)
    expect(await rules('[https://example.com](https://example.com)')).toHaveLength(0)
  })

  it('链接/图片协议与图片 mention 类型', async () => {
    expect(await rules('[x](https://example.com)')).toHaveLength(0)
    expect(await rules('[x](mailto:a@b.com)')).toHaveLength(0)
    expect(await rules('[x](tel:123)')).toHaveLength(0)
    expect(await rules('[x](./tmp/a.md)')).toHaveLength(1)
    expect(await rules('[x](#anchor)')).toHaveLength(1)
    expect(await rules('![x](data:image/png;base64,AAAA)')).toHaveLength(1)
    expect(await rules('![x](https://example.com/a.png)')).toHaveLength(0)
    expect(await rules('![x](mention://attachment/1.png)')).toHaveLength(0)
    expect(await rules('![x](mention://task/1)')).toHaveLength(1)
  })

  it('表格只报「多写非空单元格」，少列/多写空单元格/无分隔行不报', async () => {
    expect(await rules('| a | b |\n| - | - |\n| 1 |')).toHaveLength(0)
    expect(await rules('| a | b |\n| - | - |\n| 1 | 2 | |')).toHaveLength(0)
    expect(await rules('| a | b |\n| - | - |\n| 1 | 2 | 3 |')).toHaveLength(1)
    expect(await rules('| a | b |\n| 1 | 2 |')).toHaveLength(0)
    expect(await rules('命令输出：\n| a | b\n| c | d')).toHaveLength(0)
  })

  it('原生 HTML 占位、代码块里的 Markdown 不误报', async () => {
    expect(await rules('占位 <deployment> 与 <buildId>')).toHaveLength(0)
    expect(await rules(fence('md', '[x](./a.md) mention://task/1'))).toHaveLength(0)
  })

  it('缩进代码块里的字面围栏、HTML 注释不误报，引用后的新围栏不算闭合', async () => {
    // 四空格缩进代码块里展示围栏写法：前端正常显示。
    expect(
      await rules(
        [
          '示例：',
          '',
          '    ' + BT.repeat(3) + 'ts',
          '    code',
          '    ' + BT.repeat(3),
          '',
          '继续',
        ].join('\n'),
      ),
    ).toHaveLength(0)
    // 引用里未闭合的围栏会报；引用结束后另起的围栏要单独算，不能被当成它的闭合。
    const quoted = await lintMarkdown(
      ['> ' + BT.repeat(3) + 'ts', '> code', '>', '> 后文'].join('\n'),
    )
    expect(quoted.map((issue) => issue.line)).toEqual([1])
    // 引用结束后的新围栏单独算：两个未闭合块各报各的，不合并成一个。
    const afterQuote = await lintMarkdown(
      ['> ' + BT.repeat(3) + 'ts', '> code', BT.repeat(3), '', '后文'].join('\n'),
    )
    expect(afterQuote.map((issue) => issue.line)).toEqual([1, 3])
    // 紧跟代码的正文也会被吞，不需要空行才能判断。
    expect(
      await rules([BT.repeat(3) + 'sh', 'echo ok', '接下来确认输出。'].join('\n')),
    ).toHaveLength(1)
    // 完全没有内容的未闭合块不报。
    expect(await rules(['第一段', '', BT.repeat(3) + 'ts', BT.repeat(3)].join('\n'))).toHaveLength(
      0,
    )
  })

  it('围栏闭合以解析结果为准：列表缩进、HTML 注释不误报，引用/嵌套列表未闭合会报', async () => {
    // 开始缩进 4、结束缩进 2：前端正常渲染，不能拦。
    const listFence = [
      '- 步骤',
      '',
      '    ' + BT.repeat(3) + 'ts',
      '    const a = 1',
      '  ' + BT.repeat(3),
    ].join('\n')
    expect(await rules(listFence)).toHaveLength(0)
    // HTML 注释里的反引号不是围栏。
    expect(await rules(['<!--', BT.repeat(3) + 'ts', '-->', '', '正文'].join('\n'))).toHaveLength(0)
    // 引用里真正没闭合、吞掉了段落的围栏。
    expect(
      await rules(['> ' + BT.repeat(3) + 'ts', '> const a = 1', '>', '> 后文'].join('\n')),
    ).toHaveLength(1)
    // 嵌套列表里没闭合并吞掉段落的围栏。
    expect(
      await rules(
        [
          '- 外层',
          '  - 内层',
          '',
          '    ' + BT.repeat(3) + 'ts',
          '    const a = 1',
          '',
          '    后文',
        ].join('\n'),
      ),
    ).toHaveLength(1)
  })

  it('引用式链接/图片按定义地址判断', async () => {
    // 重复定义按第一条（与 CommonMark 一致），后一条不生效。
    expect(
      await rules(['[文档][a]', '', '[a]: https://example.com', '[a]: ./tmp/a.md'].join('\n')),
    ).toHaveLength(0)
    expect(
      await rules(['[文档][a]', '', '[a]: ./tmp/a.md', '[a]: https://example.com'].join('\n')),
    ).toHaveLength(1)
    expect(
      await rules(
        ['![图][b]', '', '[b]: https://example.com/a.png', '[b]: data:image/png;base64,AA'].join(
          '\n',
        ),
      ),
    ).toHaveLength(0)
    expect(await rules(['[文档][a]', '', '[a]: ./tmp/a.md'].join('\n'))).toHaveLength(1)
    expect(
      await rules(['![图][b]', '', '[b]: data:image/png;base64,AAAA'].join('\n')),
    ).toHaveLength(1)
    expect(await rules(['[文档][a]', '', '[a]: https://example.com'].join('\n'))).toHaveLength(0)
    expect(await rules(['![图][b]', '', '[b]: https://example.com/a.png'].join('\n'))).toHaveLength(
      0,
    )
  })

  it('图片不能指向 taskevent；表格多出的单元格里有图片也算内容', async () => {
    expect(await rules('![图](mention://taskevent/123/456)')).toHaveLength(1)
    expect(
      await rules(
        ['| a | b |', '| - | - |', '| 1 | 2 | ![](https://example.com/a.png) |'].join('\n'),
      ),
    ).toHaveLength(1)
    expect(await rules(['| a | b |', '| - | - |', '| 1 | 2 | |'].join('\n'))).toHaveLength(0)
  })

  it('带 box 的时序图是合法 Mermaid', async () => {
    const boxSequence = [
      'sequenceDiagram',
      '    box Purple',
      '    participant A',
      '    participant B',
      '    end',
      '    A->>B: hi',
    ].join('\n')
    expect(await rules(fence('mermaid', boxSequence))).toHaveLength(0)
  }, 30_000)

  it('错误列表最多 20 条并汇总剩余', () => {
    const issues = Array.from({ length: 23 }, (_, index) => ({
      line: index + 1,
      column: 1,
      message: '问题',
    }))
    const text = formatMarkdownIssues('评论正文', issues)
    expect(text).toContain('评论正文有 23 处 Markdown 格式问题')
    expect(text).toContain('第 20 行')
    expect(text).not.toContain('第 21 行')
    expect(text).toContain('还有 3 处未列出')
  })
})

describe('与前端契约一致', () => {
  it('链接/图片协议白名单与 webapp markdown-url 一致', async () => {
    const samples = [
      'https://example.com',
      'http://example.com',
      'mailto:a@b.com',
      'tel:123',
      'mention://task/1',
      'attachment://x',
      './relative',
      '#anchor',
      'data:image/png;base64,AAAA',
      'javascript:alert(1)',
    ]
    // webapp 的 URL 过滤属主是 webapp；跨模块只走子进程（不 import），Node 26 直接执行它的 .ts 源码。
    const webappPolicy = (urls: string[]) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            [
              'const m = await import(process.argv[1])',
              'const urls = JSON.parse(process.argv[2])',
              'console.log(JSON.stringify(urls.map((url) => ({',
              '  link: m.transformMarkdownUrl(url) !== "",',
              '  image: m.isAllowedImageSrc(url),',
              '}))))',
            ].join('\n'),
            fileURLToPath(
              new URL('../../../webapp/src/components/markdown/markdown-url.ts', import.meta.url),
            ),
            JSON.stringify(urls),
          ],
          { encoding: 'utf8' },
        ),
      ) as { link: boolean; image: boolean }[]
    const policy = webappPolicy(samples)
    for (const [index, url] of samples.entries()) {
      const linkAllowed = policy[index]!.link
      const imageAllowed = policy[index]!.image
      const content = linkAllowed ? '[x](' + url + ')' : '[x](' + url + ')'
      const issues = await lintMarkdown(content)
      const linkReported = issues.some((issue) => issue.message.includes('链接地址'))
      expect(linkReported, 'link ' + url).toBe(!linkAllowed)
      const imageIssues = await lintMarkdown('![x](' + url + ')')
      const imageReported = imageIssues.some((issue) => issue.message.includes('图片地址'))
      expect(imageReported, 'image ' + url).toBe(!imageAllowed)
    }
  })

  it('Mermaid 版本与 webapp 锁定版本一致', () => {
    const server = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    const webappLock = JSON.parse(
      readFileSync(new URL('../../../webapp/package-lock.json', import.meta.url), 'utf8'),
    )
    const locked = webappLock.packages?.['node_modules/mermaid']?.version
    expect(server.dependencies.mermaid).toBe(locked)
  })
})

describe('附件引用收集', () => {
  it('收集内联与引用式的链接/图片，行号取使用处，行内代码不算', async () => {
    const content = [
      '![图](mention://attachment/12.png)',
      '',
      '[文档][a]',
      '',
      '[a]: mention://attachment/7.md',
      '',
      '行内 ' + BT + '[x](mention://attachment/8.md)' + BT,
    ].join('\n')
    const { attachmentRefs } = await analyzeDocument(content)
    expect(attachmentRefs).toEqual([
      { ref: '12.png', line: 1, image: true },
      { ref: '7.md', line: 3, image: false },
    ])
  })

  it('引用式图片同样收成图片节点', async () => {
    const { attachmentRefs } = await analyzeDocument(
      '![图][a]\n\n[a]: mention://attachment/9.png\n',
    )
    expect(attachmentRefs).toEqual([{ ref: '9.png', line: 1, image: true }])
  })

  it('格式不合法的引用不收集（交给格式规则报错）', async () => {
    const { attachmentRefs } = await analyzeDocument('[x](mention://attachment/abc)')
    expect(attachmentRefs).toEqual([])
  })
})
