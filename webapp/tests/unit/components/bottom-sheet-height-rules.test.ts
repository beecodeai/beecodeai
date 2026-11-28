import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 底部弹层高度规则的源级契约测试：这些是共享默认值，靠人眼 review 容易漏。
 * 行为层断言见 picker-modal.test.tsx / task-agent-sheet.test.tsx / drawer.test.tsx。
 */
function read(rel: string) {
  return readFileSync(new URL('../../../' + rel, import.meta.url), 'utf8')
}

// Vitest 以 webapp 为 cwd 运行；直接按相对路径扫描，避免 import.meta.url 在测试环境的差异
const srcRoot = 'src'

function readSrc(rel: string) {
  return readFileSync(join(srcRoot, rel), 'utf8')
}

function allSrcTsx(): string[] {
  return (readdirSync(srcRoot, { recursive: true }) as string[]).filter((rel) =>
    rel.endsWith('.tsx'),
  )
}

// 还没迁到 Modal 的长内容抽屉，仍由页面自己写上限。
const LONG_CONTENT_DRAWERS = ['src/pages/providers/provider-self-test-sheet.tsx']

// 已迁到 Modal 的弹层：高度收在 Modal 里，页面不再各写一份。
const MIGRATED_TO_MODAL = [
  'src/pages/audit-log.tsx',
  'src/components/tasks/search-scope-drawer.tsx',
  'src/components/tasks/pull-request-detail-sheet.tsx',
  'src/components/chat/session-info-sheet.tsx',
  'src/components/agents/agent-test-result-drawer.tsx',
  'src/pages/computers/runtime-section.tsx',
]

describe('底部弹层高度规则（源级契约）', () => {
  it('DrawerContent 基类是下限 30 / 上限 70', () => {
    expect(read('src/components/ui/drawer.tsx')).toContain("'min-h-[30vh] max-h-[70vh]'")
  })

  it('PickerModal 用 30/70，且不再出现 40/50vh 下限', () => {
    const src = read('src/components/picker-modal.tsx')
    expect(src).toContain("'min-h-[30vh] max-h-[70vh]'")
    expect(src).not.toMatch(/min-h-\[(40|50)vh\]/)
  })

  it('没有弹层用 min-h-0 去掉下限（全量扫描 src）', () => {
    const offenders = allSrcTsx().filter((rel) => /<DrawerContent[^>]*min-h-0/.test(readSrc(rel)))
    expect(offenders).toEqual([])
  })

  it('长内容抽屉上限统一 85vh，不再有 88vh', () => {
    for (const rel of LONG_CONTENT_DRAWERS) {
      expect(read(rel)).toContain('max-h-[85vh]')
    }
    expect(read('src/pages/audit-log.tsx')).not.toContain('max-h-[88vh]')
    expect(read('src/components/tasks/search-scope-drawer.tsx')).not.toContain('max-h-[88vh]')
  })

  it('迁到 Modal 的弹层不再自己写高度，上限收在 Modal', () => {
    expect(read('src/components/ui/modal.tsx')).toContain('max-h-[85vh]')
    for (const rel of MIGRATED_TO_MODAL) {
      expect(read(rel)).not.toContain('max-h-[85vh]')
    }
  })

  it('workflow-sheet 去掉与基类同值的冗余 min', () => {
    expect(read('src/components/tasks/workflow-sheet.tsx')).not.toContain('min-h-[30vh]')
  })

  it('repo 选择器并入 PickerModal，不再自建骨架', () => {
    expect(
      existsSync(new URL('../../../src/components/repo-picker-sheet.tsx', import.meta.url)),
    ).toBe(false)
    const src = read('src/components/repo-picker.tsx')
    expect(src).toContain('PickerModal')
    expect(src).not.toContain('createPortal')
  })
})
