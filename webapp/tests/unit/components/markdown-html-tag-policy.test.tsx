import { readFileSync } from 'node:fs'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { markdownSanitizeSchema } from '@/components/markdown/markdown-content'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { MARKDOWN_RAW_HTML_TAGS } from '@/components/markdown/remark-html-tag-policy'

const htmlFixture = (name: string) =>
  readFileSync(new URL('./fixtures/markdown-html/' + name, import.meta.url), 'utf8')

describe('raw HTML 21 标签契约', () => {
  it('21 个标签按规则渲染', () => {
    const { container } = render(
      <MarkdownRenderer
        content={[
          '<a href="https://example.com">链接</a>',
          '<b>粗</b>',
          '<br>',
          '<code>代码</code>',
          '<del>删</del>',
          '<details><summary>摘要</summary>内容</details>',
          '<em>斜</em>',
          '<hr>',
          '<i>斜2</i>',
          '<img src="https://example.com/x.png" alt="图">',
          '<ins>插</ins>',
          '<kbd>Ctrl</kbd>',
          '<mark>高亮</mark>',
          '<s>删2</s>',
          '<small>小</small>',
          '<strike>删3</strike>',
          '<strong>粗2</strong>',
          '<sub>2</sub>',
          '<sup>3</sup>',
          '<u>下划线</u>',
        ].join('\n\n')}
      />,
    )
    for (const tag of MARKDOWN_RAW_HTML_TAGS) {
      expect(container.querySelector(tag), tag).not.toBeNull()
    }
  })

  it('非 void 标签裸写全部按文字', () => {
    const bare = MARKDOWN_RAW_HTML_TAGS.filter(
      (tag) => tag !== 'br' && tag !== 'hr' && tag !== 'img',
    )
    const { container } = render(
      <MarkdownRenderer content={bare.map((tag) => '<' + tag + '>').join(' ')} />,
    )
    for (const tag of bare) {
      expect(container.querySelector(tag), tag).toBeNull()
      expect(container.textContent, tag).toContain('<' + tag + '>')
    }
  })

  it('br/hr 单个生效，img 必须有允许协议的 src', () => {
    const ok = render(
      <MarkdownRenderer content={'<br><hr><img src="https://example.com/x.png" alt="图">'} />,
    )
    expect(ok.container.querySelector('br')).not.toBeNull()
    expect(ok.container.querySelector('hr')).not.toBeNull()
    expect(ok.container.querySelector('img')).toHaveAttribute('src', 'https://example.com/x.png')

    const bad = render(
      <MarkdownRenderer
        content={'<img alt="x"><img src="data:image/png;base64,AA"><img src="javascript:alert(1)">'}
      />,
    )
    expect(bad.container.querySelector('img')).toBeNull()
    expect(bad.container.textContent).toContain('<img alt="x">')
    expect(bad.container.textContent).toContain('data:image/png;base64,AA')
    expect(bad.container.textContent).toContain('javascript:alert(1)')
  })

  it('a 只有配对且 href 允许时才渲染', () => {
    const ok = render(<MarkdownRenderer content={'<a href="https://example.com">链接</a>'} />)
    expect(ok.container.querySelector('a')).toHaveAttribute('href', 'https://example.com')

    const relative = render(<MarkdownRenderer content={'<a href="/relative">相对</a>'} />)
    expect(relative.container.querySelector('a')).toBeNull()
    expect(relative.container.textContent).toContain('<a href="/relative">相对</a>')
  })

  it('不吞 <String> / a<b>c / <占位符参数>', () => {
    const { container } = render(
      <MarkdownRenderer content={'返回 List<String> 类型\n\n若 a<b>c 则成立\n\n<占位符参数>'} />,
    )
    expect(container.textContent).toContain('List<String> 类型')
    expect(container.textContent).toContain('<String>')
    expect(container.textContent).toContain('a<b>c 则成立')
    expect(container.textContent).toContain('<b>')
    expect(container.querySelector('b')).toBeNull()
    expect(container.textContent).toContain('<占位符参数>')
  })

  it('嵌套同名 / 跨段 / stray closing 按文字', () => {
    const nested = render(<MarkdownRenderer content={'<b>一 <b>二</b> 三'} />)
    expect(nested.container.querySelector('b')).toHaveTextContent('二')
    expect(nested.container.textContent).toContain('<b>一')

    const cross = render(<MarkdownRenderer content={'段落一 <b>开头\n\n段落二 结尾</b>'} />)
    expect(cross.container.querySelector('b')).toBeNull()
    expect(cross.container.textContent).toContain('<b>')
    expect(cross.container.textContent).toContain('</b>')

    const stray = render(<MarkdownRenderer content={'正文 </b> 结束'} />)
    expect(stray.container.querySelector('b')).toBeNull()
    expect(stray.container.textContent).toContain('</b>')
  })

  it('29470 真实 details（跨 html 节点 + Markdown 列表）不回归', () => {
    const { container } = render(<MarkdownRenderer content={htmlFixture('29470-details.md')} />)
    const details = container.querySelector('details')
    expect(details).not.toBeNull()
    expect(details?.querySelector('summary')).toHaveTextContent('复现、预期与验收')
    expect(details?.querySelector('ul')).not.toBeNull()
    expect(details?.textContent).toContain('验收条件')
    expect(details?.textContent).not.toContain('<details>')
  })

  it('29470 真实 details 里的 <br> 换行', () => {
    const { container } = render(<MarkdownRenderer content={htmlFixture('29470-details-br.md')} />)
    const details = container.querySelector('details')
    expect(details).not.toBeNull()
    expect(details?.querySelectorAll('br').length).toBeGreaterThan(20)
    expect(details?.textContent).toContain('Hey listen')
    expect(details?.textContent).not.toContain('<br>')
  })

  it('嵌套 details 和 details 里的代码块', () => {
    const nested = render(
      <MarkdownRenderer
        content={
          '<details><summary>外</summary><details><summary>内</summary>内容</details></details>'
        }
      />,
    )
    expect(nested.container.querySelectorAll('details')).toHaveLength(2)
    expect(nested.container.textContent).toContain('内')

    const code = render(
      <MarkdownRenderer
        content={'<details>\n<summary>代码</summary>\n\n~~~ts\nconst a = 1\n~~~\n\n</details>'}
      />,
    )
    expect(code.container.querySelector('details')).not.toBeNull()
    expect(code.container.querySelector('pre code')).toHaveTextContent('const a = 1')
  })

  it('details 无 summary 正常，未闭合/外部 summary 按文字', () => {
    const noSummary = render(<MarkdownRenderer content={'<details>内容</details>'} />)
    expect(noSummary.container.querySelector('details')).not.toBeNull()
    expect(noSummary.container.textContent).toContain('内容')

    const broken = render(<MarkdownRenderer content={'<details><summary>展开</summary>'} />)
    expect(broken.container.querySelector('details')).toBeNull()
    expect(broken.container.querySelector('summary')).toBeNull()
    expect(broken.container.textContent).toContain('<details>')
    expect(broken.container.textContent).toContain('<summary>展开</summary>')

    const outside = render(<MarkdownRenderer content={'<summary>展开</summary>'} />)
    expect(outside.container.querySelector('summary')).toBeNull()
    expect(outside.container.textContent).toContain('<summary>展开</summary>')
  })

  it('script/style/注释/doctype/大写 SCRIPT 按文字或隐藏', () => {
    const script = render(<MarkdownRenderer content={'前 <SCRIPT>alert(1)</SCRIPT> 后'} />)
    expect(script.container.querySelector('script')).toBeNull()
    expect(script.container.textContent).toContain('<SCRIPT>alert(1)</SCRIPT>')

    const style = render(<MarkdownRenderer content={'<style>p { color: red }</style>'} />)
    expect(style.container.querySelector('style')).toBeNull()
    expect(style.container.textContent).toContain('<style>p { color: red }</style>')

    const divScript = render(<MarkdownRenderer content={'<div><script>alert(1)</script></div>'} />)
    expect(divScript.container.querySelector('script')).toBeNull()
    expect(divScript.container.textContent).toContain('<div><script>alert(1)</script></div>')

    const comment = render(<MarkdownRenderer content={'前 <!-- <deployment> --> 后'} />)
    expect(comment.container.textContent).not.toContain('deployment')
    expect(comment.container.textContent).toContain('前')
    expect(comment.container.textContent).toContain('后')

    const doctype = render(<MarkdownRenderer content={'<!DOCTYPE html>\n\n正文'} />)
    expect(doctype.container.textContent).not.toContain('DOCTYPE')
    expect(doctype.container.textContent).toContain('正文')

    const divComment = render(<MarkdownRenderer content={'<div><!-- 注释 --></div>'} />)
    expect(divComment.container.textContent).toContain('<div></div>')
  })

  it('raw table/figure/time/q 文字，Markdown 等价语法仍渲染', () => {
    const raw = render(
      <MarkdownRenderer
        content={
          '<table><tr><td>1</td></tr></table>\n\n<figure><figcaption>图注</figcaption></figure>\n\n<time datetime="2026">2026</time>\n\n<q>引用</q>'
        }
      />,
    )
    expect(raw.container.querySelector('table')).toBeNull()
    expect(raw.container.querySelector('figure')).toBeNull()
    expect(raw.container.querySelector('time')).toBeNull()
    expect(raw.container.querySelector('q')).toBeNull()
    expect(raw.container.textContent).toContain('<table>')

    const markdown = render(
      <MarkdownRenderer
        content={
          '[链接](https://example.com)\n\n![图](https://example.com/x.png)\n\n|a|b|\n|-|-|\n|1|2|\n\na\nb\n\n---'
        }
      />,
    )
    expect(markdown.container.querySelector('a')).not.toBeNull()
    expect(markdown.container.querySelector('img')).not.toBeNull()
    expect(markdown.container.querySelector('table')).not.toBeNull()
    expect(markdown.container.querySelector('br')).not.toBeNull()
    expect(markdown.container.querySelector('hr')).not.toBeNull()
  })

  it('21 标签都在 sanitize 白名单，strip/注释/doctype 配置正确', () => {
    const tags = new Set(markdownSanitizeSchema.tagNames ?? [])
    for (const tag of MARKDOWN_RAW_HTML_TAGS) expect(tags.has(tag), tag).toBe(true)
    expect(markdownSanitizeSchema.strip).toEqual([])
    expect(markdownSanitizeSchema.allowComments).toBe(false)
    expect(markdownSanitizeSchema.allowDoctypes).toBe(false)
  })
})
