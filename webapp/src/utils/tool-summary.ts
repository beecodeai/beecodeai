/**
 * 工具摘要提取 — 从工具名和 JSON input 提取一行可读摘要
 *
 * 折叠态显示：操作 + 截断路径 + 行数
 * 路径截断策略：从后往前保留，保留文件名和最近目录，前面用 ... 省略
 */

import { resolveEditOperations, resolveToolFilePath } from '@/utils/tool-result-parser'

const MAX_PATH_LENGTH = 50

/** 计算文本行数（空文本为 0 行，单个字符无换行为 1 行） */
function countLines(text: string): number {
  if (text === '') return 0
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.length || 1
}

/**
 * 从后往前截断路径：保留文件名和尽可能多的右侧目录。
 *
 * 例如：
 *   /home/user/project/src/components/chat.tsx
 *   → .../src/components/chat.tsx
 */
export function truncatePath(filePath: string, maxLen: number = MAX_PATH_LENGTH): string {
  if (filePath.length <= maxLen) return filePath
  const parts = filePath.split('/')
  let result = parts.pop() || ''
  while (parts.length > 0) {
    const next = `${parts.pop()}/${result}`
    if (next.length + 4 > maxLen) break
    result = next
  }
  return `.../${result}`
}

/** 取首个非空行（去掉行首尾空白） */
function firstNonEmptyLine(text: string): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length > 0) return trimmed
  }
  return ''
}

/** 安全解析 JSON input，失败时返回 null */
function tryParseJSON(input: string): Record<string, unknown> | null {
  try {
    return JSON.parse(input)
  } catch {
    return null
  }
}

/** 折叠态兜底预览：把 input 压成一行并截断 */
function previewInput(input: string): string {
  const preview = input.replace(/\n/g, ' ').trim()
  if (preview.length <= MAX_PATH_LENGTH) return preview
  return `${preview.slice(0, MAX_PATH_LENGTH)}...`
}

/** 从工具名和 input JSON 提取关键字段，返回一行摘要 */
export function getToolSummary(toolName: string, input: string): string {
  const parsed = tryParseJSON(input)

  // JSON 解析失败时 fallback 到原始文本
  if (!parsed) return previewInput(input)

  switch (toolName) {
    case 'Bash': {
      const command = typeof parsed.command === 'string' ? parsed.command : ''
      if (command.length <= MAX_PATH_LENGTH) return command
      return `${command.slice(0, MAX_PATH_LENGTH)}...`
    }

    case 'Read': {
      const displayPath = truncatePath(resolveToolFilePath(parsed) ?? '')
      return displayPath
    }

    case 'Write': {
      const content = typeof parsed.content === 'string' ? parsed.content : ''
      const displayPath = truncatePath(resolveToolFilePath(parsed) ?? '')
      const lines = countLines(content)
      return `${displayPath}（写入 ${lines} 行）`
    }

    case 'Edit': {
      const operations = resolveEditOperations(parsed)
      if (!operations) return previewInput(input)
      const displayPath = truncatePath(resolveToolFilePath(parsed) ?? '')
      let removed = 0
      let added = 0
      for (const operation of operations) {
        removed += countLines(operation.oldString)
        added += countLines(operation.newString)
      }
      // new_string 缺失或为空字符串时（删除内容），按 old_string 行数展示为 edit
      if (added === 0 && removed > 0) {
        return `${displayPath}（编辑 ${removed} 行）`
      }
      if (removed === added && removed === 1) {
        return `${displayPath}（编辑 1 行）`
      }
      if (removed === added && removed > 1) {
        return `${displayPath}（编辑 ${removed} 行）`
      }
      if (removed === 0 || added === 0) {
        const action = removed === 0 ? '新增' : '删除'
        const count = Math.max(removed, added)
        return `${displayPath}（${action} ${count} 行）`
      }
      return `${displayPath}（编辑 -${removed}/+${added}）`
    }

    case 'Glob': {
      const pattern = typeof parsed.pattern === 'string' ? parsed.pattern : ''
      if (pattern.length <= MAX_PATH_LENGTH) return pattern
      return `${pattern.slice(0, MAX_PATH_LENGTH)}...`
    }

    case 'Grep': {
      const pattern = typeof parsed.pattern === 'string' ? parsed.pattern : ''
      if (pattern.length <= MAX_PATH_LENGTH) return pattern
      return `${pattern.slice(0, MAX_PATH_LENGTH)}...`
    }

    case 'Agent': {
      const description = typeof parsed.description === 'string' ? parsed.description : ''
      const prompt = typeof parsed.prompt === 'string' ? parsed.prompt : ''
      const text = description || prompt.slice(0, 50)
      if (text.length <= MAX_PATH_LENGTH) return text
      return `${text.slice(0, MAX_PATH_LENGTH)}...`
    }

    case 'WebSearch': {
      const query = typeof parsed.query === 'string' ? parsed.query : ''
      if (query.length <= MAX_PATH_LENGTH) return query
      return `${query.slice(0, MAX_PATH_LENGTH)}...`
    }

    case 'WebFetch':
    case 'mcp__web_reader__webReader': {
      const url = typeof parsed.url === 'string' ? parsed.url : ''
      if (url.length <= MAX_PATH_LENGTH) return url
      return `${url.slice(0, MAX_PATH_LENGTH)}...`
    }

    // Pi 代码模式：没有 description，用脚本首个非空行当折叠标题。
    case 'codemode': {
      const code = typeof parsed.code === 'string' ? parsed.code : ''
      const text = firstNonEmptyLine(code) || 'codemode'
      if (text.length <= MAX_PATH_LENGTH) return text
      return `${text.slice(0, MAX_PATH_LENGTH)}...`
    }

    // DSH（deepseekharness）PTC 工具：description 是官方声明的 UI 摘要字段
    case 'run_code': {
      const description = typeof parsed.description === 'string' ? parsed.description.trim() : ''
      const code = typeof parsed.code === 'string' ? parsed.code : ''
      const text = description || firstNonEmptyLine(code) || 'run_code'
      if (text.length <= MAX_PATH_LENGTH) return text
      return `${text.slice(0, MAX_PATH_LENGTH)}...`
    }

    default: {
      return `${toolName}: ${previewInput(input)}`
    }
  }
}
