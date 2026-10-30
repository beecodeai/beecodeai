import { describe, expect, it } from 'vitest'
import { parseDiffDocument } from '@/utils/diff-document'

const diff = (lines: string[]) => lines.join('\n')

describe('parseDiffDocument', () => {
  it('20124：说明被剥离并按锚点回填，两个 hunk 行号正确', () => {
    const input = [
      '# 44346 v8：系统提示词 2 处删字（审阅版）',
      '# 基线：main 20fbeb417 / daemon/src/services/system-prompt.md',
      '# 原则：只删引起歧义的词，不新增句子；两处各删 2 个字。',
      '# 已对 20fbeb417 git apply --check 通过。',
      '#',
      'diff --git a/daemon/src/services/system-prompt.md b/daemon/src/services/system-prompt.md',
      'index 14293bde8..1269a8b03 100644',
      '--- a/daemon/src/services/system-prompt.md',
      '+++ b/daemon/src/services/system-prompt.md',
      '@@ -138,7 +138,7 @@ BeeCodeAI 中，与用户或 Agent 的沟通都通过任务评论完成。任务',
      ' ### 父子任务',
      ' ',
      ' 一个任务可以挂在另一个任务下面（`task create --parent-task-id`）。',
      '# 改动 1（父子任务）：只删“和意见”。“方案”仍是参考（子任务要出自己的提案）；',
      '# “意见”不再被降为参考——父任务作为代行负责人的审查/批准结论按第 140 行执行。',
      '-子任务自己的提案、验收和审查由它的 executor / reviewer 在子任务会话发起；父任务的方案和意见是参考，不是定稿。',
      '+子任务自己的提案、验收和审查由它的 executor / reviewer 在子任务会话发起；父任务的方案是参考，不是定稿。',
      ' ',
      ' ## 任务阶段和流程',
      ' ',
      '@@ -157,7 +157,7 @@ BeeCodeAI 中，与用户或 Agent 的沟通都通过任务评论完成。任务',
      ' - `proposal`（提交提案）：executor 提交。',
      ' - `acceptance`（提交验收）：executor 提交。',
      ' - `accept`（审查通过，reviewer）：用 `--workflow-action accept` 回复你审的那条呈报。',
      '# 改动 2（reject 标签）：只删“实施”。“退回实施”只对验收阶段成立；提案退回不改阶段。',
      '# 改成“退回”后两种用法都成立；阶段效果在第 153 行“验收”那条已写。',
      '-- `reject`（退回实施）：用 `--workflow-action reject` 回复你审的那条呈报并写清原因。',
      '+- `reject`（退回）：用 `--workflow-action reject` 回复你审的那条呈报并写清原因。',
      ' - `confirm`（确认）：负责人执行；讨论阶段=批准实施，验收阶段=验收通过。',
      ' - `rediscuss`（回到讨论）：负责人要求重新讨论。',
      ' ',
    ].join('\n')
    const doc = parseDiffDocument(input)
    expect(doc.degraded).toBe('none')
    expect(doc.files).toHaveLength(1)
    const file = doc.files[0]!
    expect(file.oldPath).toBe('daemon/src/services/system-prompt.md')
    expect(file.newPath).toBe('daemon/src/services/system-prompt.md')
    expect(file.change).toBe('modified')
    const hunks = file.blocks.filter((block) => block.type === 'hunk')
    expect(hunks).toHaveLength(2)
    const h1 = hunks[0] as Extract<(typeof hunks)[number], { type: 'hunk' }>
    expect(h1.lineNumbersKnown).toBe(true)
    expect(h1.entries.map((entry) => entry.type)).toEqual([
      'line',
      'line',
      'line',
      'note',
      'note',
      'line',
      'line',
      'line',
      'line',
      'line',
    ])
    expect(h1.entries[5]).toMatchObject({ kind: 'removed', oldLine: 141 })
    expect(h1.entries[6]).toMatchObject({ kind: 'added', newLine: 141 })
    expect(h1.entries[5]?.segments?.map((s) => s.text).join('')).toBe(
      '子任务自己的提案、验收和审查由它的 executor / reviewer 在子任务会话发起；父任务的方案和意见是参考，不是定稿。',
    )
    expect(doc.preamble).toHaveLength(5)
    expect(doc.preamble.every((entry) => entry.type === 'note')).toBe(true)
  })

  it('标准 diff：文件头、hunk、上下文、增删行', () => {
    const doc = parseDiffDocument(
      diff([
        'diff --git a/a.ts b/a.ts',
        'index 111..222 100644',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1,3 +1,3 @@',
        ' const a = 1',
        '-const b = 2',
        '+const b = 3',
        ' const c = 4',
      ]),
    )
    expect(doc.degraded).toBe('none')
    const file = doc.files[0]!
    expect(file.oldPath).toBe('a.ts')
    expect(file.newPath).toBe('a.ts')
    const hunk = file.blocks.find((block) => block.type === 'hunk') as { entries: any[] }
    expect(hunk.entries.map((entry) => entry.kind ?? entry.type)).toEqual([
      'context',
      'removed',
      'added',
      'context',
    ])
    expect(hunk.entries[1].oldLine).toBe(2)
    expect(hunk.entries[2].newLine).toBe(2)
  })

  it('短 diff：标题是 RawLine，内容行无行号', () => {
    const doc = parseDiffDocument(
      diff(['--- comment create（status=held）', '-hint: old', '+hint: new']),
    )
    expect(doc.degraded).toBe('none')
    const file = doc.files[0]!
    expect(file.oldPath).toBeNull()
    expect(file.newPath).toBeNull()
    expect(file.blocks[0]).toMatchObject({ type: 'raw', text: '--- comment create（status=held）' })
    expect(file.blocks[1]).toMatchObject({ type: 'line', kind: 'removed', text: 'hint: old' })
    expect(file.blocks[1]).not.toHaveProperty('oldLine')
  })

  it('成对短 diff 头解析路径', () => {
    const doc = parseDiffDocument(diff(['--- a/x', '+++ b/x', '-old', '+new']))
    const file = doc.files[0]!
    expect(file.oldPath).toBe('x')
    expect(file.newPath).toBe('x')
    expect(file.change).toBe('modified')
  })

  it('整块词级：-b -c / +a +b +c 只有 a 新增', () => {
    const doc = parseDiffDocument(diff(['@@ -1,2 +1,3 @@', ' b', ' c', '+a']))
    const hunk = doc.files[0]!.blocks.find((block) => block.type === 'hunk') as any
    const added = hunk.entries.filter((entry: any) => entry.kind === 'added')
    expect(added).toHaveLength(1)
    expect(added[0].segments?.map((s: any) => s.text).join('')).toBe('a')
    expect(added[0].segments?.some((s: any) => s.changed)).toBe(true)
  })

  it('combined 标 degraded', () => {
    const doc = parseDiffDocument(diff(['diff --cc a/x', '@@@ -1,1 -1,1 +1,1 @@@', '- a', '+ b']))
    expect(doc.degraded).toBe('combined')
  })
})
