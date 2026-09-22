/**
 * CLI 输出格式化模块
 *
 * 提供表格和详情两种输出格式，支持 --json 全局选项。
 */

/**
 * 表格列定义
 */
export interface TableColumn {
  /** 列标题 */
  header: string
  /** 从行数据中取值的键名 */
  key: string
  /** 自定义格式化（可选） */
  format?: (value: unknown, row: Record<string, unknown>) => string
}

/**
 * 格式化表格输出
 *
 * 自动计算列宽，左对齐文本列，右对齐数字列。
 *
 * @param rows 数据行数组
 * @param columns 列定义
 */
export function formatTable(
  rows: Record<string, unknown>[],
  columns: TableColumn[],
  write: (value: string) => void,
): void {
  // fail-loud：传错类型（例如把列表信封 { items: [...] } 直接传入）不能被
  // `rows.length === 0` 静默放行，否则会在 reduce 处以 minify 后的报错崩溃。
  if (!Array.isArray(rows) || rows.some((row) => row === null || typeof row !== 'object')) {
    throw new Error('formatTable: 期望数据行数组，实际收到非数组或非对象行')
  }
  if (rows.length === 0) {
    write('(无数据)')
    return
  }

  // 计算每列的最大宽度
  const widths = columns.map((col) => {
    const headerLen = col.header.length
    const maxDataLen = rows.reduce((max, row) => {
      const raw = row[col.key]
      const val = col.format ? col.format(raw, row) : formatValue(raw)
      return Math.max(max, val.length)
    }, 0)
    return Math.max(headerLen, maxDataLen)
  })

  // 打印表头
  const headerLine = columns.map((col, i) => col.header.padEnd(widths[i])).join('  ')
  write(headerLine)

  // 打印数据行
  for (const row of rows) {
    const line = columns
      .map((col, i) => {
        const raw = row[col.key]
        const val = col.format ? col.format(raw, row) : formatValue(raw)
        return val.padEnd(widths[i])
      })
      .join('  ')
    write(line)
  }
}

/**
 * 格式化详情输出（key-value 对）
 *
 * @param obj 数据对象
 * @param fields 字段定义 [key, label] 数组
 */
export function formatDetail(
  obj: Record<string, unknown>,
  fields: [string, string][],
  write: (value: string) => void,
): void {
  // 计算 label 最大宽度
  const maxLabelLen = fields.reduce((max, [, label]) => Math.max(max, label.length), 0)

  for (const [key, label] of fields) {
    const raw = obj[key]
    const val = formatValue(raw)
    write(`${label.padEnd(maxLabelLen + 2)}${val}`)
  }
}

/** 输出创建评论的轻量摘要，避免长正文再次写入 Agent 上下文。 */
export function formatCommentCreateResult(
  obj: Record<string, unknown>,
  write: (value: string) => void,
): void {
  const content = String(obj.content ?? '')
  const lines = content.split('\n')
  const labelWidth = Math.max('内容'.length, '开头'.length, '结尾'.length, '阶段'.length)
  const preview = (value: string): string => value.replaceAll('\n', '\\n')
  formatDetail(
    obj,
    [
      ['id', 'ID'],
      ['taskId', '任务'],
      ['authorId', '作者'],
      ['createdAt', '创建时间'],
    ],
    write,
  )
  write(
    `${'内容'.padEnd(labelWidth + 2)}${content.length} 字符 / ${lines.length} 行 / ${Buffer.byteLength(content, 'utf8')} 字节`,
  )
  if (content.length <= 100) {
    write(`${'内容'.padEnd(labelWidth + 2)}${preview(content)}`)
  } else {
    write(`${'开头'.padEnd(labelWidth + 2)}${preview(content.slice(0, 50))}`)
    write(`${'结尾'.padEnd(labelWidth + 2)}${preview(content.slice(-50))}`)
  }
  if (obj.oldStage !== undefined || obj.newStage !== undefined) {
    write(
      `${'阶段'.padEnd(labelWidth + 2)}${String(obj.oldStage ?? '(无)')} → ${String(obj.newStage ?? '(无)')}`,
    )
  }
  if (obj.workflowAction !== undefined) {
    write(`${'流程动作'.padEnd(labelWidth + 2)}${String(obj.workflowAction)}`)
    write(`${'流程'.padEnd(labelWidth + 2)}${String(obj.oldStage)} → ${String(obj.newStage)}`)
  }
  const appliedChanges = obj.agentChanges
  if (Array.isArray(appliedChanges) && appliedChanges.length > 0) {
    write(`${'成员变更'}  ${appliedChanges.map(formatAgentChange).join('；')}`)
  }
  write(
    '提示：评论已发出，不代表turn结束，不要停下来等回复；若还有可做的工作且无需等待确认的，立即继续执行。',
  )
}

/** 把一条成员变更格式化成一句话。 */
function formatAgentChange(change: unknown): string {
  const c = change as {
    action?: string
    role?: string
    agentId?: number
    toAgentId?: number | null
  }
  switch (c.action) {
    case 'assign_agent':
      return `加入 ${c.agentId}`
    case 'pause_agent':
      return `停用 ${c.agentId}`
    case 'resume_agent':
      return `恢复 ${c.agentId}`
    case 'remove_agent':
      return `移除 ${c.agentId}`
    case 'assign_role':
      return `${c.role} → ${c.toAgentId}`
    default:
      return c.action ?? '未知'
  }
}

/**
 * 格式化单个值为人类友好的字符串
 */
function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '-'
  if (Array.isArray(value)) return value.join(', ')
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? '是' : '否'
  return String(value)
}

/**
 * 格式化时间戳为本地时间字符串
 */
export function formatTimestamp(ts: unknown): string {
  if (typeof ts !== 'number' || ts === 0) return '-'
  return new Date(ts).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

/**
 * 截断字符串到指定长度
 */
export function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str
  return `${str.slice(0, maxLen - 3)}...`
}

/**
 * 格式化字节数为人类可读字符串（1024 进制）。
 *
 * 用于内存展示，返回如 "256K" / "1.5G" 的紧凑格式。
 */
export function formatMemBytes(bytes: number): string {
  if (bytes > 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}G`
  if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)}M`
  return `${(bytes / 1024).toFixed(0)}K`
}

/**
 * 格式化字节/秒速率为人类可读字符串。
 *
 * 用于 IO 速率展示，返回如 "1.2 KB/s" / "5.0 MB/s" 的格式。
 */
export function formatBps(bps: number): string {
  if (bps >= 1024 * 1024 * 1024) return `${(bps / 1024 / 1024 / 1024).toFixed(1)} GB/s`
  if (bps >= 1024 * 1024) return `${(bps / 1024 / 1024).toFixed(1)} MB/s`
  if (bps >= 1024) return `${(bps / 1024).toFixed(1)} KB/s`
  return `${bps.toFixed(0)} B/s`
}
