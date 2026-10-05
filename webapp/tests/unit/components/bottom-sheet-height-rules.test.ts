import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * 底部弹层高度规则的源级契约测试：这些是共享默认值，靠人眼 review 容易漏。
 * 行为层断言见 picker-modal.test.tsx / task-agent-sheet.test.tsx / drawer.test.tsx。
 */
function read(rel: string) {
  return readFileSync(new URL('../../../' + rel, import.meta.url), 'utf8')
}

const LONG_CONTENT_SHEETS = [
  'src/pages/audit-log.tsx',
  'src/components/tasks/search-scope-drawer.tsx',
  'src/pages/providers/provider-self-test-sheet.tsx',
  'src/components/tasks/pull-request-detail-sheet.tsx',
  'src/components/tasks/task-detail-sheet.tsx',
  'src/components/chat/session-info-sheet.tsx',
  'src/components/agents/agent-test-result-drawer.tsx',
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

  it('没有弹层用 min-h-0 去掉下限', () => {
    for (const rel of [
      'src/pages/performance/request-detail.tsx',
      'src/components/user-card/user-card-sheet.tsx',
      'src/components/attachment-preview/download-confirm-sheet.tsx',
    ]) {
      expect(read(rel)).not.toMatch(/<DrawerContent[^>]*min-h-0/)
    }
  })

  it('内容很长的抽屉上限统一 85vh，不再有 88vh', () => {
    for (const rel of LONG_CONTENT_SHEETS) {
      expect(read(rel)).toContain('max-h-[85vh]')
    }
    expect(read('src/pages/audit-log.tsx')).not.toContain('max-h-[88vh]')
    expect(read('src/components/tasks/search-scope-drawer.tsx')).not.toContain('max-h-[88vh]')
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
