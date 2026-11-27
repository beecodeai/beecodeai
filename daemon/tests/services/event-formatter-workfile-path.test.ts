import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import { formatBatch, formatTaskEvent } from '../../src/services/event-formatter'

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
const workfiles = new Map([
  [ref, '/home/boss/.beecodeai-prod/tasks/45208/files/db-backup-k3f9a.tar.gz'],
])

describe('workfile 本机路径补充', () => {
  it('在真正的 Markdown 链接后补本机路径', () => {
    const text = formatTaskEvent(comment(`附件 ${link} 在这里`), 1, false, { workfiles })
    expect(text).toContain(
      `附件 ${link}（本机路径：/home/boss/.beecodeai-prod/tasks/45208/files/db-backup-k3f9a.tar.gz） 在这里`,
    )
  })

  it('没有元数据、跨电脑或未下发的 ref 原样保留', () => {
    expect(formatTaskEvent(comment(link), 1, false, { workfiles: new Map() })).toContain(link)
    expect(formatTaskEvent(comment(link), 1, false, {})).toContain(link)
    const other = 'mention://workfile/99/345.gz'
    const text = formatTaskEvent(comment(`[x](${other})`), 1, false, { workfiles })
    expect(text).toContain(`[x](${other})`)
    expect(text).not.toContain('本机路径')
  })

  it('缩进代码块（4 空格）里的 ref 不补路径', () => {
    const indented = formatTaskEvent(comment(`示例：\n\n    ${link}\n\n结束`), 1, false, {
      workfiles,
    })
    expect(indented).not.toContain('本机路径')
  })

  it('列表与引用里的代码块也不补路径', () => {
    const quoted = formatTaskEvent(comment(`> \`\`\`\n> ${link}\n> \`\`\``), 1, false, {
      workfiles,
    })
    expect(quoted).not.toContain('本机路径')

    const listed = formatTaskEvent(comment(`- 示例\n\n  \`\`\`\n  ${link}\n  \`\`\``), 1, false, {
      workfiles,
    })
    expect(listed).not.toContain('本机路径')
  })

  it('缩进块前后的真实链接照常补路径', () => {
    const text = formatTaskEvent(
      comment(`真实 ${link}\n\n    ${link}\n\n再引用 ${link}`),
      1,
      false,
      { workfiles },
    )
    expect(text.match(/本机路径/g)).toHaveLength(2)
  })

  it('代码块与行内代码里的 ref 不补路径', () => {
    const fenced = formatTaskEvent(comment(`\`\`\`md\n${link}\n\`\`\``), 1, false, { workfiles })
    expect(fenced).not.toContain('本机路径')

    const inline = formatTaskEvent(comment(`示例 \`${link}\` 结束`), 1, false, { workfiles })
    expect(inline).not.toContain('本机路径')
  })

  it('一条消息里多个 ref 各自补自己的路径', () => {
    const second = 'mention://workfile/12/346.xlsx'
    const text = formatTaskEvent(comment(`${link}\n\n[y](${second})`), 1, false, {
      workfiles: new Map([
        ...workfiles,
        [second, '/home/boss/.beecodeai-prod/tasks/45208/files/y-k3f9a.xlsx'],
      ]),
    })
    expect(text).toContain('db-backup-k3f9a.tar.gz）')
    expect(text).toContain('y-k3f9a.xlsx）')
  })

  it('formatBatch 把投递上下文传给每条事件', () => {
    const text = formatBatch([comment(link)], 1, false, { workfiles })
    expect(text).toContain('本机路径：/home/boss')
  })
})
