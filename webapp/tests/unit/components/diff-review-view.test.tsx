import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { DiffReviewView } from '@/components/diff/diff-review-view'
import { parseDiffDocument } from '@/utils/diff-document'

const raw20124 = readFileSync(resolve(process.cwd(), 'tests/unit/fixtures/diff/20124.diff'), 'utf8')

describe('DiffReviewView', () => {
  it('说明卡 CSS 显式无边框，左右用柔和过渡', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')
    expect(css).toContain('.diff-review-note')
    expect(css).toContain('linear-gradient')
    expect(css).not.toMatch(/\.diff-review-note[^}]*border-left/)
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
    expect(note.className).toContain('ml-[36px]')
    expect(note.className).toContain('bg-[#fff8e6]')
    expect(note.className).toContain('border-0')
    expect(note.className).toContain('shadow-none')
    expect(note.className).toContain('before:hidden')
    expect(note.className).not.toContain('border-l')
    expect(note.textContent).toContain('44346 v8：系统提示词')
    expect(note.textContent).toContain('基线')

    const meta = container.querySelector('.diff-review-file-meta') as HTMLElement
    expect(meta.textContent).toContain('+2')
    expect(meta.textContent).toContain('-2')
    expect(meta.textContent).toContain('2 个 hunk')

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
    expect(container.textContent).not.toContain('个 hunk')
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

    const short = parseDiffDocument(['--- comment create（status=held）', '-a', '+b'].join('\n'))
    const shortView = render(<DiffReviewView document={short} />)
    expect(shortView.container.querySelector('.diff-review-file')?.textContent).toBe(
      '--- comment create（status=held）',
    )
  })

  it('degraded 文档不渲染阅读模式', () => {
    const document = parseDiffDocument('@@ -1,2 +1,1 @@\n-a\n-b\n+c\n')
    expect(document.degraded).toBe('none')
    const combined = parseDiffDocument('diff --cc a/x\n@@@ -1,1 -1,1 +1,1 @@@\n- a\n+ b\n')
    const { container } = render(<DiffReviewView document={combined} />)
    expect(container.querySelector('.diff-review')).toBeNull()
  })
})
