import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { DiffReviewView } from '@/components/diff/diff-review-view'
import { parseDiffDocument } from '@/utils/diff-document'

const raw20124 = readFileSync(resolve(process.cwd(), 'tests/unit/fixtures/diff/20124.diff'), 'utf8')

describe('DiffReviewView', () => {
  it('说明块铺满整行，图标在行号槽内', () => {
    const document = parseDiffDocument(raw20124)
    const { container } = render(<DiffReviewView document={document} />)
    const note = container.querySelector('.diff-review-note') as HTMLElement
    expect(note.className).toContain('bg-[#fff8e6]')
    expect(note.className).not.toContain('ml-')
    expect(note.className).not.toContain('mr-')
    const gutter = note.firstElementChild as HTMLElement
    expect(gutter.className).toContain('w-9')
    expect(gutter.querySelector('[aria-label="说明"]')).not.toBeNull()
  })

  it('wrap 时说明卡长文本也折行，默认不折行', () => {
    const document = parseDiffDocument(raw20124)
    const defaultView = render(<DiffReviewView document={document} />)
    const defaultNote = defaultView.container.querySelector('.diff-review-note-text') as HTMLElement
    expect(defaultNote.className).toContain('whitespace-pre')
    expect(defaultNote.className).not.toContain('whitespace-pre-wrap')
    defaultView.unmount()

    const wrapped = render(<DiffReviewView document={document} wrap />)
    const wrappedNote = wrapped.container.querySelector('.diff-review-note-text') as HTMLElement
    expect(wrappedNote.className).toContain('whitespace-pre-wrap')
    expect(wrappedNote.className).toContain('break-words')
  })

  it('阅读模式是横向滚动容器，长行不折行', () => {
    const document = parseDiffDocument(raw20124)
    const { container } = render(<DiffReviewView document={document} />)
    const scroll = container.querySelector('.diff-review') as HTMLElement
    expect(scroll.className).toContain('overflow-x-auto')
    const content = scroll.firstElementChild as HTMLElement
    expect(content.className).toContain('w-max')
    expect(content.className).toContain('min-w-full')
    const text = container.querySelector('.diff-review-text') as HTMLElement
    expect(text.className).toContain('whitespace-pre')
    expect(text.className).not.toContain('whitespace-pre-wrap')
  })

  it('wrap 时取消横向滚动，行文本可折行', () => {
    const document = parseDiffDocument(raw20124)
    const { container } = render(<DiffReviewView document={document} wrap />)
    const scroll = container.querySelector('.diff-review') as HTMLElement
    expect(scroll.className).toContain('overflow-x-hidden')
    const content = scroll.firstElementChild as HTMLElement
    expect(content.className).toContain('w-full')
    expect(content.className).not.toContain('w-max')
    const text = container.querySelector('.diff-review-text') as HTMLElement
    expect(text.className).toContain('whitespace-pre-wrap')
    expect(text.className).toContain('break-words')
  })

  it('行号槽不固定，整块一起横向滚动', () => {
    const document = parseDiffDocument(raw20124)
    const { container } = render(<DiffReviewView document={document} />)
    const rows = [...container.querySelectorAll('.diff-review-row')] as HTMLElement[]
    expect(rows.length).toBeGreaterThan(0)
    // 行号是行内第一个子元素：跟着内容一起滚，不能 sticky（否则滚到右边会只剩一列数字）
    const gutters = rows.map((row) => row.firstElementChild as HTMLElement)
    for (const gutter of gutters) {
      expect(gutter.className).not.toContain('sticky')
    }
    // 空槽（文件末尾无换行行）也只是一段宽度，不再需要撑满行高或自带底色
    const note = container.querySelector('.diff-review-note') as HTMLElement
    const noteGutter = note.firstElementChild as HTMLElement
    expect(noteGutter.className).not.toContain('sticky')
    expect(noteGutter.querySelector('[aria-label="说明"]')).not.toBeNull()
    // 行的底色只由增删决定，上下文行不再额外补底色
    const addedRow = rows.find((row) => row.className.includes('bg-[#dafbe1]'))
    const contextRow = rows.find((row) => row.textContent?.includes('### 父子任务'))
    expect(addedRow).toBeTruthy()
    expect(contextRow?.className).not.toContain('bg-background')
  })

  it('20124：单列槽、说明卡、hunk 条、文件摘要', () => {
    const document = parseDiffDocument(raw20124)
    const { container } = render(<DiffReviewView document={document} />)
    expect(container.querySelector('.diff-view')).toBeNull()
    expect(container.querySelectorAll('.diff-review-hunk-header')).toHaveLength(2)
    expect(container.querySelectorAll('.diff-review-note')).toHaveLength(3)
    expect(container.querySelectorAll('[aria-label="说明"]')).toHaveLength(3)
    expect(container.textContent).not.toContain('说明')
    const note = container.querySelector('.diff-review-note') as HTMLElement
    expect(note.className).toContain('bg-[#fff8e6]')
    expect(note.textContent).toContain('44346 v8：系统提示词')
    expect(note.textContent).toContain('基线')

    const meta = container.querySelector('.diff-review-file-meta') as HTMLElement
    expect(meta.textContent).toContain('+2')
    expect(meta.textContent).toContain('-2')
    expect(meta.textContent).toContain('2 个片段')

    const rows = [...container.querySelectorAll('.diff-review-row')] as HTMLElement[]
    expect(rows.length).toBe(16)
    expect(rows.some((row) => row.textContent?.includes('-141'))).toBe(true)
    expect(rows.some((row) => row.textContent?.includes('+141'))).toBe(true)
    const context = rows.find((row) => row.textContent?.includes('### 父子任务'))
    expect(context?.textContent?.startsWith(' 138')).toBe(true)
    expect(container.textContent).toContain('旧 138-144 / 新 138-144')
  })

  it('compact：只有一行文件信息，不渲染计数/chip', () => {
    const document = parseDiffDocument(raw20124)
    const { container } = render(<DiffReviewView document={document} variant="compact" />)
    expect(container.querySelector('.diff-review-file-path')?.textContent).toContain(
      'daemon/src/services/system-prompt.md',
    )
    const meta = container.querySelector('.diff-review-file-meta')
    expect(meta).toBeNull()
    expect(container.textContent).not.toContain('个片段')
    expect(container.querySelectorAll('.diff-review-note')).toHaveLength(3)
  })

  it('文件摘要：rename/mode-only/binary/短 diff 标题', () => {
    const rename = parseDiffDocument(
      [
        'diff --git a/old.ts b/new.ts',
        'similarity index 100%',
        'rename from old.ts',
        'rename to new.ts',
      ].join('\n'),
    )
    const renamed = render(<DiffReviewView document={rename} />)
    expect(renamed.container.textContent).toContain('old.ts → new.ts')
    expect(renamed.container.textContent).toContain('重命名')
    renamed.unmount()

    const mode = parseDiffDocument(
      ['diff --git a/run.sh b/run.sh', 'old mode 100644', 'new mode 100755'].join('\n'),
    )
    const modeView = render(<DiffReviewView document={mode} />)
    expect(modeView.container.textContent).toContain('100644 → 100755')
    modeView.unmount()

    const binary = parseDiffDocument(
      [
        'diff --git a/img.png b/img.png',
        'new file mode 100644',
        'Binary files /dev/null and b/img.png differ',
      ].join('\n'),
    )
    const binaryView = render(<DiffReviewView document={binary} />)
    expect(binaryView.container.textContent).toContain('二进制')
    expect(binaryView.container.textContent).not.toContain('+0')
    binaryView.unmount()

    // 短 diff 只有 --- 标题、没有文件路径：标题仍然当文件头，走同一套渲染
    const short = parseDiffDocument(['--- comment create（status=held）', '-a', '+b'].join('\n'))
    const shortView = render(<DiffReviewView document={short} />)
    const shortHeader = shortView.container.querySelector('.diff-review-file') as HTMLElement
    expect(shortHeader.textContent).toContain('--- comment create（status=held）')
    expect(shortHeader.querySelector('.diff-review-file-meta')?.textContent).toContain('短 diff')
    shortView.unmount()

    // 短 diff 没有文件头也没有标题时，不再兜底渲染一行 "diff"
    const noPath = parseDiffDocument(['# 说明', '-a', '+b'].join('\n'))
    const noPathView = render(<DiffReviewView document={noPath} />)
    expect(noPathView.container.querySelector('.diff-review-file')).toBeNull()
    expect(noPathView.container.textContent).not.toContain('diff')
  })

  it('degraded 文档不渲染阅读模式', () => {
    const document = parseDiffDocument('@@ -1,2 +1,1 @@\n-a\n-b\n+c\n')
    expect(document.degraded).toBe('none')
    const combined = parseDiffDocument('diff --cc a/x\n@@@ -1,1 -1,1 +1,1 @@@\n- a\n+ b\n')
    const { container } = render(<DiffReviewView document={combined} />)
    expect(container.querySelector('.diff-review')).toBeNull()
  })
})
