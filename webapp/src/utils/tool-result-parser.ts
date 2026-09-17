/**
 * 工具 input/result JSON 安全解析
 *
 * - 从 input JSON 中提取 tool-specific 字段（file_path, content, command 等）
 * - 从 result 字符串中提取结构化信息
 * - 所有解析失败时返回 null，调用方需自行 fallback
 */

export interface ReadInput {
  filePath: string
}

export interface WriteInput {
  filePath: string
  content: string
}

export interface EditInput {
  filePath: string
  oldString: string
  newString: string
}

export interface BashInput {
  command: string
}

export interface BashResult {
  stdout: string
  stderr: string
  returnCode: number
}

function tryParseJSON(input: string): Record<string, unknown> | null {
  try {
    return JSON.parse(input) as Record<string, unknown>
  } catch {
    return null
  }
}

export function parseReadInput(input: string): ReadInput | null {
  const parsed = tryParseJSON(input)
  if (!parsed) return null
  const filePath = parsed.file_path
  if (typeof filePath !== 'string') return null
  return { filePath }
}

export function parseWriteInput(input: string): WriteInput | null {
  const parsed = tryParseJSON(input)
  if (!parsed) return null
  const filePath = parsed.file_path
  const content = parsed.content
  if (typeof filePath !== 'string' || typeof content !== 'string') return null
  return { filePath, content }
}

export function parseEditInput(input: string): EditInput | null {
  const parsed = tryParseJSON(input)
  if (!parsed) return null
  const filePath = parsed.file_path
  const oldString = parsed.old_string
  const newString = parsed.new_string
  if (
    typeof filePath !== 'string' ||
    typeof oldString !== 'string' ||
    typeof newString !== 'string'
  ) {
    return null
  }
  return { filePath, oldString, newString }
}

export function parseBashInput(input: string): BashInput | null {
  const parsed = tryParseJSON(input)
  if (!parsed) return null
  const command = parsed.command
  if (typeof command !== 'string') return null
  return { command }
}

/**
 * 解析 Bash 结果。
 *
 * Bash 工具有两种返回形式：
 * 1. 结构化 JSON：{"stdout":"...","stderr":"...","return_code":0}
 * 2. 纯字符串：工具包装层直接返回的命令输出
 *
 * 本函数优先尝试 JSON 解析；解析失败时返回 null，由 UI 层按纯文本展示。
 */
export function parseBashResult(result: string): BashResult | null {
  const parsed = tryParseJSON(result)
  if (!parsed) return null
  const stdout = parsed.stdout
  const stderr = parsed.stderr
  const returnCode = parsed.return_code
  if (typeof stdout !== 'string' || typeof stderr !== 'string' || typeof returnCode !== 'number') {
    return null
  }
  return { stdout, stderr, returnCode }
}

/** 读取结果：非空字符串即内容；空/纯空白返回 null */
export function parseReadResult(result: string): string | null {
  if (result.trim().length === 0) return null
  return result
}

// ─── DSH（deepseekharness）适配 ──────────────────────────────────────────

export interface RunCodeInput {
  code: string
  description?: string
}

/** 解析 DSH `run_code` 输入：{ code, description? }。 */
export function parseRunCodeInput(input: string): RunCodeInput | null {
  const parsed = tryParseJSON(input)
  if (!parsed) return null
  const code = parsed.code
  if (typeof code !== 'string') return null
  const description = typeof parsed.description === 'string' ? parsed.description : undefined
  return { code, description }
}

/**
 * 解包 DSH 工具结果信封。
 *
 * DSH 的 normalized tool_result content 是 JSON 字符串：
 *   {"type":"content","content":{"type":"text","text":"<正文>"}}
 * 且外层是 `content`、内层是 `text` 时才解包；其余形态原样返回（对 canonical 结果幂等）。
 */
export function unwrapToolResultEnvelope(content: string): string {
  if (!content.trimStart().startsWith('{')) return content
  const parsed = tryParseJSON(content)
  if (!parsed) return content
  if (parsed.type !== 'content') return content
  const inner = parsed.content
  if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return content
  const block = inner as Record<string, unknown>
  if (block.type !== 'text' || typeof block.text !== 'string') return content
  return block.text
}
