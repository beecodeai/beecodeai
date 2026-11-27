import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import { formatBatch } from '../../src/services/event-formatter'

const time = new Date(2026, 10, 27, 11, 0, 0).getTime()

function comment(content: string): TaskEvent {
  return {
    id: 7,
    taskId: 45208,
    type: 'comment',
    authorType: 'user',
    authorId: 1,
    createdAt: time,
    content,
  } as TaskEvent
}

const ref = 'mention://workfile/12/345.gz'
const link = `[db-backup.tar.gz](${ref})`
const path = '/home/boss/.beecodeai-prod/daemon/tasks/45208/files/db-backup-k3f9a2m1.tar.gz'
const workfiles = new Map([[ref, path]])

describe('workfile 本机路径节点', () => {
  it('在事件之后追加 workfile 节点，正文不改', () => {
    const text = formatBatch([comment(`附件 ${link} 在这里`)], 1, false, { workfiles })
    expect(text).toContain(`附件 ${link} 在这里`)
    expect(text).toContain(`<workfile ref="${ref}" path="${path}" />`)
    // 节点在事件之后，不改 <content> 里的正文。
    expect(text.indexOf('<workfile')).toBeGreaterThan(text.indexOf('</user-comment>'))
  })

  it('没有元数据、跨电脑或未下发的 ref 不输出节点', () => {
    expect(formatBatch([comment(link)], 1, false, { workfiles: new Map() })).not.toContain(
      '<workfile',
    )
    expect(formatBatch([comment(link)], 1, false, {})).not.toContain('<workfile')

    const other = 'mention://workfile/99/345.gz'
    const text = formatBatch([comment(`[x](${other})`)], 1, false, { workfiles })
    expect(text).toContain(`[x](${other})`)
    expect(text).not.toContain('<workfile')
  })

  it('围栏、缩进代码块与行内代码里的 ref 不算链接，不输出节点', () => {
    const fenced = formatBatch([comment(`\`\`\`md\n${link}\n\`\`\``)], 1, false, {
      workfiles,
    })
    expect(fenced).not.toContain('<workfile')

    const indented = formatBatch([comment(`示例：\n\n    ${link}\n\n结束`)], 1, false, {
      workfiles,
    })
    expect(indented).not.toContain('<workfile')

    const inline = formatBatch([comment(`示例 \`${link}\` 结束`)], 1, false, { workfiles })
    expect(inline).not.toContain('<workfile')
  })

  it('一条消息里多个 ref 各输出自己的节点，按出现顺序', () => {
    const second = 'mention://workfile/12/346.xlsx'
    const text = formatBatch([comment(`${link}\n\n[y](${second})`)], 1, false, {
      workfiles: new Map([...workfiles, [second, '/data/tasks/45208/files/y-k3f9a2m1.xlsx']]),
    })
    expect(text).toContain(`<workfile ref="${ref}" path="${path}" />`)
    expect(text).toContain(
      `<workfile ref="${second}" path="/data/tasks/45208/files/y-k3f9a2m1.xlsx" />`,
    )
    expect(text.indexOf(`${ref}"`)).toBeLessThan(text.indexOf(`${second}"`))
  })
})
