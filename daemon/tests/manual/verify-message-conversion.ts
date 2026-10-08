/**
 * Agent Session 消息转换验证脚本
 *
 * 从各 Runtime 获取原始消息数据，经过转换逻辑，输出多层数据供人工比对。
 *
 * 用法:
 *   # 列出所有可验证的 session（按 item 数排序）
 *   npx tsx tests/manual/verify-message-conversion.ts --list
 *
 *   # 验证特定 session
 *   npx tsx tests/manual/verify-message-conversion.ts --session-id <id>
 *
 *   # 验证特定 task 的所有非 Claude session
 *   npx tsx tests/manual/verify-message-conversion.ts --task-id <id>
 *
 *   # 只验证特定 runtime 类型
 *   npx tsx tests/manual/verify-message-conversion.ts --runtime opencode
 *
 *   # 指定数据库路径（默认生产库）
 *   npx tsx tests/manual/verify-message-conversion.ts --db-path ~/custom.db
 *
 * 输出: tmp/verify-<sessionId>.json
 *
 * ============================================================================
 * 架构
 * ============================================================================
 *
 * 数据获取:
 *   Codex:  读取 ~/.codex/sessions/ 下的 rollout JSONL 文件
 *   OpenCode: 通过 session.messages() REST API 获取
 *   Claude: SDK getSessionMessages()（作为参考基准，无需转换验证）
 *
 * 转换管线 (Codex):
 *   OpenAI response_item (rollout JSONL)
 *     → [openaiToThreadItems()] 模拟 app-server 内部转换
 *     → ThreadItem (userMessage/agentMessage/commandExecution/...)
 *     → [convertThreadItem()] 我们的代码
 *     → RuntimeMessage (text/thinking/tool_use/tool_result/...)
 *     → [toSDKMessage()] 我们的代码
 *     → SDKMessage
 *
 * 转换管线 (OpenCode):
 *   Part (session.messages() API)
 *     → [convertPart()] 我们的代码
 *     → RuntimeMessage
 *     → [toSDKMessage()] 我们的代码
 *     → SDKMessage
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// ============================================================================
// 类型定义
// ============================================================================

/** OpenAI rollout 中的 response_item 类型 */
type OpenAIMessage = {
  type: 'message'
  role: 'user' | 'assistant' | 'developer' | 'system'
  content: Array<{ type: 'input_text'; text: string } | { type: 'output_text'; text: string }>
}

type OpenAIReasoning = {
  type: 'reasoning'
  summary: string[]
  encrypted_content?: string
  content?: string[]
}

type OpenAIFunctionCall = {
  type: 'function_call'
  name: string
  arguments: string
  call_id: string
}

type OpenAIFunctionCallOutput = {
  type: 'function_call_output'
  call_id: string
  output: string
}

type OpenAICustomToolCall = {
  type: 'custom_tool_call'
  status: string
  call_id: string
  name: string
  input: string
}

type OpenAICustomToolCallOutput = {
  type: 'custom_tool_call_output'
  call_id: string
  output: string
}

type OpenAIWebSearchCall = {
  type: 'web_search_call'
  status: string
  action: {
    type: string
    query: string
    queries?: string[]
  }
}

type OpenAIResponseItem =
  | OpenAIMessage
  | OpenAIReasoning
  | OpenAIFunctionCall
  | OpenAIFunctionCallOutput
  | OpenAICustomToolCall
  | OpenAICustomToolCallOutput
  | OpenAIWebSearchCall
  | { type: string; [key: string]: unknown }

/** Rollout JSONL 中的一行 */
type RolloutLine = {
  timestamp: string
  type: 'session_meta' | 'event_msg' | 'response_item' | 'turn_context'
  payload: unknown
}

/** ThreadItem 类型（与 message-mapper.ts 对齐） */
type ThreadItem = {
  type: string
  id: string
  [key: string]: unknown
}

/** RuntimeMessage 类型（与 types.ts 对齐） */
type RuntimeMessage = {
  type: string
  [key: string]: unknown
}

/** 简化的 SDKMessage */
type SDKMessage = {
  type: string
  [key: string]: unknown
}

/** 单条消息的验证条目 */
type VerificationEntry = {
  index: number
  source: string
  /** 该条目对应的原始 item（配对项可能包含多个，如 function_call + function_call_output） */
  raw: unknown[]
  thread_item?: ThreadItem
  runtime_messages: RuntimeMessage[]
  sdk_messages: SDKMessage[]
  warnings: string[]
}

/** Session 验证报告 */
type VerificationReport = {
  generatedAt: string
  sessionId: string
  runtimeType: string
  taskId: number
  agentId: string
  workdir: string
  runtimeSessionId: string | null
  credential: string
  summary: {
    total_raw_items: number
    total_thread_items: number
    total_runtime_messages: number
    total_sdk_messages: number
    raw_item_types: Record<string, number>
    runtime_msg_types: Record<string, number>
    warnings: string[]
    /** 错误/异常专项统计 */
    error_summary: {
      /** 命令执行中 exitCode != 0 或 status='failed' 的数量 */
      error_commands: number
      /** 命令执行中 exitCode === 0 的正常命令 */
      success_commands: number
      /** streaming chunk 数量（无 exitCode，进程仍在运行） */
      streaming_chunks: number
      /** 被 convertThreadItem 静默丢弃的条目数 */
      silently_dropped: number
      /** 已知但未支持的 ThreadItem 类型列表 */
      unsupported_types: string[]
      /** 原始 rollout 中未映射为 ThreadItem 的类型列表 */
      unmapped_raw_types: string[]
    }
  }
  pipeline: VerificationEntry[]
}

// ============================================================================
// 工具函数
// ============================================================================

/** 简易 CLI 参数解析 */
function parseArgs(): Record<string, string | boolean> {
  const args: Record<string, string | boolean> = {}
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = process.argv[i + 1]
      if (next && !next.startsWith('--')) {
        args[key] = next
        i++
      } else {
        args[key] = true
      }
    }
  }
  return args
}

/** 默认数据库路径（跟随 BEECODEAI_ENV，未设则 dev→data/） */
async function getDefaultDbPath(): Promise<string> {
  const { getBeecodeaiDir, getEnvSuffix } = await import('../../src/env-config.js')
  return join(getBeecodeaiDir(), `beecodeai${getEnvSuffix()}.db`)
}

/** Codex sessions 目录 */
function getCodexSessionsDir(): string {
  const home = process.env.HOME || '/home/ubuntu'
  return join(home, '.codex', 'sessions')
}

/** OpenCode server 默认地址 */
const OPENCODE_SERVER_URL = 'http://127.0.0.1:4096'

// ============================================================================
// 数据库查询
// ============================================================================

interface SessionRow {
  id: string
  taskId: number
  agentId: string
  workdir: string
  runtimeType: string
  runtimeSessionId: string | null
  createdAt: number
  endedAt: number | null
}

async function querySessions(
  dbPath: string,
  filters?: { sessionId?: string; taskId?: number; runtimeType?: string },
): Promise<SessionRow[]> {
  // 动态导入 bun:sqlite
  const { Database } = await import('bun:sqlite')
  const db = new Database(dbPath, { readonly: true })

  try {
    let sql = `
      SELECT id, taskId, agentId, workdir, runtimeType, runtimeSessionId, createdAt, endedAt
      FROM sessions
      WHERE 1=1
    `
    const params: unknown[] = []

    if (filters?.sessionId) {
      sql += ' AND id = ?'
      params.push(filters.sessionId)
    }
    if (filters?.taskId) {
      sql += ' AND taskId = ?'
      params.push(filters.taskId)
    }
    if (filters?.runtimeType) {
      sql += ' AND runtimeType = ?'
      params.push(filters.runtimeType)
    }

    sql += ' ORDER BY createdAt DESC'

    const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>
    return rows.map(
      (r): SessionRow => ({
        id: r.id as string,
        taskId: r.taskId as string,
        agentId: r.agentId as string,
        workdir: r.workdir as string,
        runtimeType: r.runtimeType as string,
        runtimeSessionId: r.runtimeSessionId as string | null,
        createdAt: r.createdAt as number,
        endedAt: r.endedAt as number | null,
      }),
    )
  } finally {
    db.close()
  }
}

// ============================================================================
// Codex: Rollout JSONL → ThreadItem → RuntimeMessage → SDKMessage
// ============================================================================

/** 查找 Codex session 对应的 rollout 文件 */
function findCodexRolloutFile(threadId: string): string | null {
  const sessionsDir = getCodexSessionsDir()

  function scanDir(dir: string): string | null {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return null
    }

    for (const entry of entries) {
      const full = join(dir, entry)
      try {
        if (statSync(full).isDirectory()) {
          const found = scanDir(full)
          if (found) return found
        } else if (entry.includes(threadId) && entry.endsWith('.jsonl')) {
          return full
        }
      } catch {
        // 跳过
      }
    }
    return null
  }

  return scanDir(sessionsDir)
}

/** 解析 rollout 文件，提取所有 response_item */
function parseRolloutFile(filePath: string): { lines: RolloutLine[]; items: OpenAIResponseItem[] } {
  const content = readFileSync(filePath, 'utf-8')
  const lines: RolloutLine[] = []
  const items: OpenAIResponseItem[] = []

  for (const line of content.trim().split('\n')) {
    try {
      const obj = JSON.parse(line) as RolloutLine
      lines.push(obj)
      if (obj.type === 'response_item') {
        items.push(obj.payload as OpenAIResponseItem)
      }
    } catch {
      // 跳过无法解析的行
    }
  }

  return { lines, items }
}

/**
 * 安全地将 function_call_output 转为字符串。
 * 部分 output 可能是数组（如 image data）或对象，需做兼容处理。
 */
function safeStringOutput(output: unknown): string {
  if (typeof output === 'string') return output
  if (output === null || output === undefined) return ''
  return JSON.stringify(output)
}

/**
 * 将 OpenAI 格式的 response_item 转换为 ThreadItem 数组。
 *
 * 模拟 Codex app-server 内部的 OpenAI → ThreadItem 转换逻辑。
 * 关键点：function_call + function_call_output 需要按 call_id 配对。
 */
function openaiToThreadItems(items: OpenAIResponseItem[]): {
  threadItems: ThreadItem[]
  /** 并行数组，记录每个 ThreadItem 对应的原始 item 索引（配对项有 2 个索引） */
  rawSources: number[][]
  unmapped: OpenAIResponseItem[]
  warnings: string[]
} {
  const result: ThreadItem[] = []
  const rawSources: number[][] = []
  const unmapped: OpenAIResponseItem[] = []
  const warnings: string[] = []

  // 收集 function_call 和 function_call_output，用于配对
  const functionCalls = new Map<string, { item: OpenAIFunctionCall; idx: number }>()
  const functionCallOutputs = new Map<string, { item: OpenAIFunctionCallOutput; idx: number }>()
  const customToolCalls = new Map<string, { item: OpenAICustomToolCall; idx: number }>()
  const customToolCallOutputs = new Map<string, { item: OpenAICustomToolCallOutput; idx: number }>()

  // 第一遍：分类收集（记录原始索引）
  items.forEach((item, idx) => {
    switch (item.type) {
      case 'function_call':
        functionCalls.set(item.call_id, { item, idx })
        break
      case 'function_call_output':
        functionCallOutputs.set(item.call_id, { item, idx })
        break
      case 'custom_tool_call':
        customToolCalls.set(item.call_id, { item, idx })
        break
      case 'custom_tool_call_output':
        customToolCallOutputs.set(item.call_id, { item, idx })
        break
    }
  })

  // 第二遍：转换（itemIndex 从 1 开始，用于显示序号）
  let itemIndex = 0
  const processedCallIds = new Set<string>()

  for (const item of items) {
    itemIndex++

    switch (item.type) {
      case 'message': {
        const msg = item as OpenAIMessage
        const text = msg.content
          .filter((c) => 'text' in c)
          .map((c) => ('text' in c ? (c as { text: string }).text : ''))
          .join('\n')

        if (msg.role === 'user') {
          result.push({
            type: 'userMessage',
            id: `item-${itemIndex}`,
            content: msg.content.map((c) => ({
              type: 'text',
              text: 'text' in c ? (c as { text: string }).text : '',
            })),
          })
          rawSources.push([itemIndex - 1])
        } else {
          // assistant / developer / system
          result.push({
            type: 'agentMessage',
            id: `item-${itemIndex}`,
            text,
          })
          rawSources.push([itemIndex - 1])
        }
        break
      }

      case 'reasoning': {
        const r = item as OpenAIReasoning
        result.push({
          type: 'reasoning',
          id: `item-${itemIndex}`,
          summary: r.summary || [],
          content: r.content || (r.encrypted_content ? ['[ENCRYPTED]'] : []),
        })
        rawSources.push([itemIndex - 1])
        if (r.encrypted_content) {
          warnings.push(`[item ${itemIndex}] reasoning 内容已加密，无法验证 thinking 文本内容`)
        }
        break
      }

      case 'function_call': {
        const fc = item as OpenAIFunctionCall
        // 等待 function_call_output 出现后一起处理
        if (functionCallOutputs.has(fc.call_id) && !processedCallIds.has(fc.call_id)) {
          const fcoEntry = functionCallOutputs.get(fc.call_id)!
          const fco = fcoEntry.item
          processedCallIds.add(fc.call_id)

          let args: unknown = {}
          try {
            args = JSON.parse(fc.arguments)
          } catch {
            args = { raw: fc.arguments }
          }

          // 解析 output 中的 exit code
          const exitCodeMatch = safeStringOutput(fco.output).match(/Process exited with code (\d+)/)
          const exitCode = exitCodeMatch ? parseInt(exitCodeMatch[1], 10) : null
          const isError = exitCode !== null && exitCode !== 0

          // 提取纯输出内容
          const outputMatch = safeStringOutput(fco.output).match(/Output:\n([\s\S]*)$/)
          const cleanOutput = outputMatch ? outputMatch[1].trim() : safeStringOutput(fco.output)

          if (fc.name === 'exec_command') {
            result.push({
              type: 'commandExecution',
              id: `item-${itemIndex}`,
              command:
                (args as Record<string, unknown>).cmd ||
                (args as Record<string, unknown>).command ||
                '',
              cwd: (args as Record<string, unknown>).workdir || '',
              processId: null,
              source: 'codex',
              status: isError ? 'failed' : 'completed',
              commandActions: [],
              aggregatedOutput: cleanOutput,
              exitCode,
              durationMs: null,
            })
            rawSources.push([itemIndex - 1, fcoEntry.idx])
          } else if (fc.name.startsWith('mcp__')) {
            // MCP 工具调用
            const parts = fc.name.split('__')
            result.push({
              type: 'mcpToolCall',
              id: `item-${itemIndex}`,
              server: parts[1] || 'unknown',
              tool: parts.slice(2).join('__') || fc.name,
              status: isError ? 'failed' : 'completed',
              arguments: args,
              result: isError ? null : { content: [{ type: 'text', text: cleanOutput }] },
              error: isError ? { message: cleanOutput } : null,
              durationMs: null,
            })
            rawSources.push([itemIndex - 1, fcoEntry.idx])
          } else if (fc.name === 'update_plan') {
            // update_plan → plan ThreadItem（convertThreadItem 映射为 system(plan)）
            const planText =
              typeof (args as Record<string, unknown>).plan === 'string'
                ? (args as Record<string, unknown>).plan
                : JSON.stringify((args as Record<string, unknown>).plan)
            result.push({
              type: 'plan',
              id: `item-${itemIndex}`,
              text: planText,
            })
            rawSources.push([itemIndex - 1, fcoEntry.idx])
          } else if (
            fc.name === 'spawn_agent' ||
            fc.name === 'wait_agent' ||
            fc.name === 'close_agent'
          ) {
            // Codex sub-agent 管理调用 → app-server 映射为 collabAgentToolCall
            // convertThreadItem 显式跳过该类型（default 分支），属预期行为
            result.push({
              type: 'collabAgentToolCall',
              id: `item-${itemIndex}`,
              agentType: (args as Record<string, unknown>).agent_type || 'unknown',
              action: fc.name,
            })
            rawSources.push([itemIndex - 1, fcoEntry.idx])
            warnings.push(
              `[item ${itemIndex}] ${fc.name} → collabAgentToolCall — convertThreadItem 静默丢弃（非 bug）`,
            )
          } else {
            result.push({
              type: 'dynamicToolCall',
              id: `item-${itemIndex}`,
              tool: fc.name,
              arguments: args,
              status: isError ? 'failed' : 'completed',
              contentItems: [{ type: 'output_text', text: cleanOutput }],
              success: !isError,
              durationMs: null,
            })
            rawSources.push([itemIndex - 1, fcoEntry.idx])
            warnings.push(
              `[item ${itemIndex}] dynamicToolCall name="${fc.name}" — convertThreadItem 静默丢弃该类型（非 bug，详见 message-mapper.ts default 分支）`,
            )
          }
        }
        // 如果 output 还没出现，跳过（等 output 出现时一起处理）
        break
      }

      case 'function_call_output': {
        const fco = item as OpenAIFunctionCallOutput
        // 如果 call 已经处理过（在 function_call 分支），跳过
        if (processedCallIds.has(fco.call_id)) break

        // 如果 call 还没出现，先记录下来
        const fcEntry = functionCalls.get(fco.call_id)
        if (fcEntry && !processedCallIds.has(fco.call_id)) {
          // 重新处理 call（output 先出现于 call 之前）
          const fc = fcEntry.item
          let args: unknown = {}
          try {
            args = JSON.parse(fc.arguments)
          } catch {
            args = { raw: fc.arguments }
          }

          const exitCodeMatch = safeStringOutput(fco.output).match(/Process exited with code (\d+)/)
          const exitCode = exitCodeMatch ? parseInt(exitCodeMatch[1], 10) : null
          const isError = exitCode !== null && exitCode !== 0
          const outputMatch = safeStringOutput(fco.output).match(/Output:\n([\s\S]*)$/)
          const cleanOutput = outputMatch ? outputMatch[1].trim() : safeStringOutput(fco.output)

          processedCallIds.add(fco.call_id)

          if (fc.name === 'exec_command') {
            result.push({
              type: 'commandExecution',
              id: `item-${itemIndex}`,
              command:
                (args as Record<string, unknown>).cmd ||
                (args as Record<string, unknown>).command ||
                '',
              cwd: (args as Record<string, unknown>).workdir || '',
              processId: null,
              source: 'codex',
              status: isError ? 'failed' : 'completed',
              commandActions: [],
              aggregatedOutput: cleanOutput,
              exitCode,
              durationMs: null,
            })
            rawSources.push([fcEntry.idx, itemIndex - 1])
          } else if (fc.name === 'update_plan') {
            const planText =
              typeof (args as Record<string, unknown>).plan === 'string'
                ? (args as Record<string, unknown>).plan
                : JSON.stringify((args as Record<string, unknown>).plan)
            result.push({
              type: 'plan',
              id: `item-${itemIndex}`,
              text: planText,
            })
            rawSources.push([fcEntry.idx, itemIndex - 1])
          } else if (
            fc.name === 'spawn_agent' ||
            fc.name === 'wait_agent' ||
            fc.name === 'close_agent'
          ) {
            result.push({
              type: 'collabAgentToolCall',
              id: `item-${itemIndex}`,
              agentType: (args as Record<string, unknown>).agent_type || 'unknown',
              action: fc.name,
            })
            rawSources.push([fcEntry.idx, itemIndex - 1])
            warnings.push(
              `[item ${itemIndex}] ${fc.name} → collabAgentToolCall — convertThreadItem 静默丢弃（非 bug）`,
            )
          } else {
            result.push({
              type: 'dynamicToolCall',
              id: `item-${itemIndex}`,
              tool: fc.name,
              arguments: args,
              status: isError ? 'failed' : 'completed',
              contentItems: [{ type: 'output_text', text: cleanOutput }],
              success: !isError,
              durationMs: null,
            })
            rawSources.push([fcEntry.idx, itemIndex - 1])
            warnings.push(
              `[item ${itemIndex}] dynamicToolCall name="${fc.name}" — convertThreadItem 静默丢弃该类型`,
            )
          }
        }
        break
      }

      case 'custom_tool_call': {
        const ctc = item as OpenAICustomToolCall
        const ctcoEntry = customToolCallOutputs.get(ctc.call_id)
        if (ctc.name === 'apply_patch' && ctcoEntry && !processedCallIds.has(ctc.call_id)) {
          const ctco = ctcoEntry.item
          processedCallIds.add(ctc.call_id)

          result.push({
            type: 'fileChange',
            id: `item-${itemIndex}`,
            changes: [{ path: '', kind: 'modify', diff: ctc.input }],
            status: safeStringOutput(ctco.output).includes('Success') ? 'applied' : 'failed',
          })
          rawSources.push([itemIndex - 1, ctcoEntry.idx])
        } else if (ctc.name === 'apply_patch') {
          // 没有 output 或已处理 → 只生成 fileChange（无 output 配对）
          result.push({
            type: 'fileChange',
            id: `item-${itemIndex}`,
            changes: [{ path: '', kind: 'modify', diff: ctc.input }],
            status: ctc.status === 'completed' ? 'applied' : ctc.status,
          })
          rawSources.push([itemIndex - 1])
        } else {
          unmapped.push(item)
          warnings.push(`[item ${itemIndex}] custom_tool_call name="${ctc.name}" 未映射`)
        }
        break
      }

      case 'web_search_call': {
        const wsc = item as OpenAIWebSearchCall
        result.push({
          type: 'webSearch',
          id: `item-${itemIndex}`,
          query: wsc.action.query,
          action: wsc.action,
        })
        rawSources.push([itemIndex - 1])
        break
      }

      default:
        unmapped.push(item)
        warnings.push(
          `[item ${itemIndex}] 未知类型 "${(item as Record<string, string>).type}" 未处理`,
        )
    }
  }

  return { threadItems: result, rawSources, unmapped, warnings }
}

// ============================================================================
// OpenCode: Part → RuntimeMessage → SDKMessage
// ============================================================================

interface OpenCodeMessage {
  info: { role: string }
  parts: unknown[]
}

async function fetchOpenCodeMessages(
  sessionId: string,
  workdir: string,
): Promise<{ messages: OpenCodeMessage[]; error?: string }> {
  try {
    const { createOpencodeClient } = await import('@opencode-ai/sdk')
    const client = createOpencodeClient({
      baseUrl: OPENCODE_SERVER_URL,
      directory: workdir,
    })
    const res = await client.session.messages({ path: { id: sessionId } })
    return { messages: res.data as OpenCodeMessage[] }
  } catch (e) {
    return { messages: [], error: e instanceof Error ? e.message : String(e) }
  }
}

// ============================================================================
// 转换函数（动态导入 src/runtime 模块）
// ============================================================================

let _convertThreadItem: ((item: ThreadItem) => RuntimeMessage[]) | null = null
let _convertPart: ((part: unknown) => RuntimeMessage[]) | null = null
let _toSDKMessage: ((msg: RuntimeMessage) => SDKMessage) | null = null

async function loadConverters(): Promise<void> {
  if (_convertThreadItem) return

  // 动态导入 TypeScript 源文件
  const codexMapper = await import('../../src/runtime/codex/message-mapper')
  const opencodeConverter = await import('../../src/runtime/shared/opencode-v1-converter')
  const runtimeTypes = await import('../../src/runtime/types')

  _convertThreadItem = codexMapper.convertThreadItem
  _convertPart = opencodeConverter.convertPart
  _toSDKMessage = runtimeTypes.toSDKMessage
}

// ============================================================================
// 验证逻辑
// ============================================================================

async function verifyCodexSession(session: SessionRow): Promise<VerificationReport | null> {
  if (!session.runtimeSessionId) {
    console.error(`  Codex session ${session.id} 没有 runtimeSessionId (thread_id)`)
    return null
  }

  const rolloutFile = findCodexRolloutFile(session.runtimeSessionId)
  if (!rolloutFile) {
    console.error(`  找不到 rollout 文件 for thread ${session.runtimeSessionId}`)
    return null
  }

  console.log(`  Rollout 文件: ${rolloutFile}`)
  const { items } = parseRolloutFile(rolloutFile)
  console.log(`  原始 items: ${items.length}`)

  const {
    threadItems,
    rawSources,
    unmapped,
    warnings: mappingWarnings,
  } = openaiToThreadItems(items)
  console.log(`  ThreadItems: ${threadItems.length}, 未映射: ${unmapped.length}`)

  await loadConverters()

  const pipeline: VerificationEntry[] = []
  const runtimeMsgTypes: Record<string, number> = {}

  for (let i = 0; i < threadItems.length; i++) {
    const ti = threadItems[i]
    // 通过 rawSources 正确关联原始 items（配对项有多个索引）
    const sourceIndices = rawSources[i] || []
    const rawItems = sourceIndices.map((idx) => items[idx])

    const rms = _convertThreadItem!(ti)
    const sdks = rms.map((rm) => _toSDKMessage!(rm))

    for (const rm of rms) {
      runtimeMsgTypes[rm.type] = (runtimeMsgTypes[rm.type] || 0) + 1
    }

    const entryWarnings: string[] = []
    if (i < mappingWarnings.length) {
      // 映射警告关联到具体条目
    }

    pipeline.push({
      index: i,
      source: `rollout item[${i}] type=${ti.type}`,
      raw: rawItems,
      thread_item: ti,
      runtime_messages: rms,
      sdk_messages: sdks,
      warnings: entryWarnings,
    })
  }

  // 添加未映射的原始 item
  for (let i = 0; i < unmapped.length; i++) {
    pipeline.push({
      index: threadItems.length + i,
      source: `rollout item (unmapped)`,
      raw: [unmapped[i]],
      runtime_messages: [],
      sdk_messages: [],
      warnings: ['此 item 无法映射到 ThreadItem，请人工审查'],
    })
  }

  const rawItemTypes: Record<string, number> = {}
  for (const item of items) {
    const t = (item as Record<string, string>).type || 'unknown'
    rawItemTypes[t] = (rawItemTypes[t] || 0) + 1
  }

  // ── 错误/异常摘要 ────────────────────────────────────────────────
  let errorCommands = 0
  let successCommands = 0
  let streamingChunks = 0
  let silentlyDropped = 0
  const unsupportedTypes = new Set<string>()
  const unmappedRawTypes = new Set<string>()

  for (const entry of pipeline) {
    const ti = entry.thread_item
    const rms = entry.runtime_messages

    if (ti?.type === 'commandExecution') {
      const exitCode = ti.exitCode as number | null
      const status = ti.status as string | undefined
      if (exitCode === null || exitCode === undefined) {
        streamingChunks++
      } else if (exitCode !== 0 || status === 'failed') {
        errorCommands++
      } else {
        successCommands++
      }

      // 验证 is_error 传递
      if (rms.length >= 2) {
        const toolResult = rms[1]
        const expectedError = status === 'failed' || (exitCode !== null && exitCode !== 0)
        if (toolResult.is_error !== expectedError) {
          entry.warnings.push(
            `is_error 不匹配: 期望=${expectedError}, 实际=${toolResult.is_error}, exitCode=${exitCode}, status=${status}`,
          )
        }
      }
    }

    // 统计静默丢弃
    if (
      rms.length === 0 &&
      ti &&
      ['dynamicToolCall', 'collabAgentToolCall'].includes(ti.type as string)
    ) {
      silentlyDropped++
      unsupportedTypes.add(ti.type as string)
    }

    // 收集未映射条目类型
    if (!ti && entry.warnings.length > 0) {
      const rawType = (entry.raw[0] as Record<string, string>)?.type
      if (rawType) unmappedRawTypes.add(rawType)
    }
  }

  const errorSummary = {
    error_commands: errorCommands,
    success_commands: successCommands,
    streaming_chunks: streamingChunks,
    silently_dropped: silentlyDropped,
    unsupported_types: [...unsupportedTypes],
    unmapped_raw_types: [...unmappedRawTypes],
  }

  return {
    generatedAt: new Date().toISOString(),
    sessionId: session.id,
    runtimeType: 'codex',
    taskId: session.taskId,
    agentId: session.agentId,
    workdir: session.workdir,
    runtimeSessionId: session.runtimeSessionId,
    credential: rolloutFile,
    summary: {
      total_raw_items: items.length,
      total_thread_items: threadItems.length,
      total_runtime_messages: pipeline.reduce((sum, e) => sum + e.runtime_messages.length, 0),
      total_sdk_messages: pipeline.reduce((sum, e) => sum + e.sdk_messages.length, 0),
      raw_item_types: rawItemTypes,
      runtime_msg_types: runtimeMsgTypes,
      warnings: mappingWarnings,
      error_summary: errorSummary,
    },
    pipeline,
  }
}

async function verifyOpenCodeSession(session: SessionRow): Promise<VerificationReport | null> {
  if (!session.runtimeSessionId) {
    console.error(`  OpenCode session ${session.id} 没有 runtimeSessionId`)
    return null
  }

  console.log(`  获取 OpenCode 消息: ${session.runtimeSessionId}`)
  const { messages, error } = await fetchOpenCodeMessages(session.runtimeSessionId, session.workdir)

  if (error) {
    console.error(`  获取消息失败: ${error}`)
    return null
  }

  console.log(`  消息数: ${messages.length}`)

  await loadConverters()

  const pipeline: VerificationEntry[] = []
  const runtimeMsgTypes: Record<string, number> = {}
  const rawItemTypes: Record<string, number> = {}
  let partIdx = 0

  for (let mi = 0; mi < messages.length; mi++) {
    const msg = messages[mi]

    // 用户消息: 与 history.ts 对齐——直接构造 SDKMessage，不经 RuntimeMessage
    // 注：验证脚本为展示转换全貌，额外记录了 RuntimeMessage 中间态
    if (msg.info.role === 'user') {
      for (const part of msg.parts) {
        const p = part as Record<string, unknown>
        rawItemTypes[p.type as string] = (rawItemTypes[p.type as string] || 0) + 1

        if (p.type === 'text') {
          // 模拟 history.ts: 直接构造 user SDKMessage
          const sdk: SDKMessage = {
            type: 'user',
            message: {
              role: 'user',
              content: [{ type: 'text', text: p.text as string }],
            },
            parent_tool_use_id: null,
          } as unknown as SDKMessage

          pipeline.push({
            index: partIdx++,
            source: `msg[${mi}].parts user text`,
            raw: [part],
            runtime_messages: [],
            sdk_messages: [sdk],
            warnings: [],
          })
        } else {
          // history.ts 跳过非 text 的 user part，记录为提醒
          pipeline.push({
            index: partIdx++,
            source: `msg[${mi}].parts user ${p.type}`,
            raw: [part],
            runtime_messages: [],
            sdk_messages: [],
            warnings: [`用户消息中的非文本 Part "${p.type}"（history.ts 跳过此类 Part）`],
          })
        }
      }
      continue
    }

    // Assistant 消息: 与 history.ts 一致——convertPart → toSDKMessage
    for (const part of msg.parts) {
      const p = part as Record<string, unknown>
      rawItemTypes[p.type as string] = (rawItemTypes[p.type as string] || 0) + 1

      const rms = _convertPart!(part)
      const sdks = rms.map((rm) => _toSDKMessage!(rm))

      for (const rm of rms) {
        runtimeMsgTypes[rm.type] = (runtimeMsgTypes[rm.type] || 0) + 1
      }

      // 空转换检测：区分预期行为与异常
      const warnings: string[] = []
      const toolStatus = (p as { state?: { status?: string } }).state?.status
      if (rms.length === 0) {
        if (p.type === 'text') {
          if (p.synthetic || p.ignored) {
            // synthetic/ignored 文本被 convertTextPart 过滤，预期行为
          } else if (!(p as { time?: { end?: number } }).time?.end) {
            warnings.push(`text part 无 time.end（中间态，convertTextPart 过滤）`)
          } else if (!p.text) {
            warnings.push(`text part 内容为空`)
          } else {
            warnings.push(
              `text part 被意外过滤（synthetic=${p.synthetic}, ignored=${p.ignored}, time.end=${!!(p as { time?: { end?: number } }).time?.end}, text="${String(p.text).substring(0, 50)}"）`,
            )
          }
        } else if (p.type === 'tool') {
          if (toolStatus === 'running' || toolStatus === 'pending') {
            // pending/running 工具被 convertToolPart 过滤，预期行为
          } else {
            warnings.push(`tool part status="${toolStatus}" 未生成消息`)
          }
        } else if (p.type === 'reasoning') {
          if (!(p as { time?: { end?: number } }).time?.end) {
            // 中间态 reasoning 被 convertReasoningPart 过滤，预期行为
          } else {
            warnings.push(
              `reasoning part 有 time.end 但被过滤（text="${String(p.text).substring(0, 50)}"）`,
            )
          }
        } else if (p.type === 'step-start' || p.type === 'step-finish') {
          // step 边界不投影 normalized（仅 raw 落库），预期行为
        } else if (p.type !== undefined) {
          warnings.push(`未知 part 类型 "${p.type}" — convertPart 返回空数组`)
        }
      }

      pipeline.push({
        index: partIdx++,
        source: `msg[${mi}].${msg.info.role} part[${p.type}]`,
        raw: [part],
        runtime_messages: rms,
        sdk_messages: sdks,
        warnings,
      })
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    sessionId: session.id,
    runtimeType: 'opencode',
    taskId: session.taskId,
    agentId: session.agentId,
    workdir: session.workdir,
    runtimeSessionId: session.runtimeSessionId,
    credential: `OpenCode API ${OPENCODE_SERVER_URL}`,
    summary: {
      total_raw_items: partIdx,
      total_thread_items: 0, // OpenCode 不使用 ThreadItem
      total_runtime_messages: pipeline.reduce((sum, e) => sum + e.runtime_messages.length, 0),
      total_sdk_messages: pipeline.reduce((sum, e) => sum + e.sdk_messages.length, 0),
      raw_item_types: rawItemTypes,
      runtime_msg_types: runtimeMsgTypes,
      warnings: error ? [error] : [],
    },
    pipeline,
  }
}

// ============================================================================
// 输出
// ============================================================================

function saveReport(report: VerificationReport, outputDir: string): string {
  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true })
  }

  const filename = `verify-${report.sessionId.substring(0, 8)}.json`
  const filepath = join(outputDir, filename)
  writeFileSync(filepath, JSON.stringify(report, null, 2), 'utf-8')
  console.log(`  报告已保存: ${filepath}`)
  return filepath
}

// ============================================================================
// CLI 入口
// ============================================================================

async function main(): Promise<void> {
  const args = parseArgs()

  // --help
  if (args.help) {
    console.log(`
Agent Session 消息转换验证脚本

用法:
  npx tsx tests/manual/verify-message-conversion.ts [选项]

选项:
  --list                 列出所有可验证的 session
  --session-id <id>      验证特定 session
  --task-id <id>         验证某个 task 的所有非 Claude session
  --runtime <type>       只验证特定 runtime (codex|opencode)
  --db-path <path>       数据库路径（默认跟随 BEECODEAI_ENV，未设则 dev→data/）
  --output-dir <dir>     报告输出目录（默认: tmp/）
  --help                 显示此帮助

示例:
  npx tsx tests/manual/verify-message-conversion.ts --list
  npx tsx tests/manual/verify-message-conversion.ts --runtime opencode
  npx tsx tests/manual/verify-message-conversion.ts --session-id <id>
`)
    return
  }

  const dbPath = (args['db-path'] as string) || (await getDefaultDbPath())
  const outputDir = (args['output-dir'] as string) || join(process.cwd(), 'tmp')

  console.log(`数据库: ${dbPath}`)
  console.log(`输出目录: ${outputDir}\n`)

  // --list
  if (args.list) {
    console.log('=== 所有非 Claude session ===\n')
    const sessions = await querySessions(dbPath, { runtimeType: undefined })

    // 检查每个 session 是否有可验证的数据
    for (const s of sessions) {
      if (s.runtimeType === 'claude') continue
      let dataInfo = ''
      if (s.runtimeType === 'codex' && s.runtimeSessionId) {
        const rolloutFile = findCodexRolloutFile(s.runtimeSessionId)
        if (rolloutFile) {
          try {
            const { items } = parseRolloutFile(rolloutFile)
            dataInfo = `rollout: ${items.length} items`
          } catch {
            dataInfo = 'rollout: parse error'
          }
        } else {
          dataInfo = 'rollout: 未找到'
        }
      } else if (s.runtimeType === 'opencode' && s.runtimeSessionId) {
        dataInfo = `session: ${s.runtimeSessionId}`
      }
      const status = s.endedAt ? 'ended' : 'active'
      console.log(
        `  ${s.runtimeType.padEnd(10)} ${status.padEnd(7)} task=${s.taskId.padEnd(30)} agent=${s.agentId.padEnd(20)} ${dataInfo}`,
      )
    }
    console.log(
      `\n共 ${sessions.filter((s) => s.runtimeType !== 'claude').length} 个非 Claude session`,
    )
    return
  }

  // 查询 session
  const sessions = await querySessions(dbPath, {
    sessionId: args['session-id'] as string | undefined,
    taskId: args['task-id'] as string | undefined,
    runtimeType: args.runtime as string | undefined,
  })

  // 过滤掉 Claude session（无需验证）
  const toVerify = sessions.filter((s) => s.runtimeType !== 'claude')

  if (toVerify.length === 0) {
    console.log('未找到可验证的 session。用 --list 查看所有 session。')
    return
  }

  console.log(`待验证 session: ${toVerify.length}\n`)

  for (const session of toVerify) {
    console.log(`\n=== ${session.runtimeType} session: ${session.id} ===`)
    console.log(`  Task: ${session.taskId}, Agent: ${session.agentId}`)

    let report: VerificationReport | null = null

    if (session.runtimeType === 'codex') {
      report = await verifyCodexSession(session)
    } else if (session.runtimeType === 'opencode') {
      report = await verifyOpenCodeSession(session)
    } else {
      console.log(`  跳过不支持的 runtime: ${session.runtimeType}`)
      continue
    }

    if (report) {
      saveReport(report, outputDir)

      // 输出摘要
      const s = report.summary
      console.log(`\n  摘要:`)
      console.log(`    原始 items: ${s.total_raw_items}`)
      if (s.total_thread_items > 0) {
        console.log(`    ThreadItems: ${s.total_thread_items}`)
      }
      console.log(`    RuntimeMessages: ${s.total_runtime_messages}`)
      console.log(`    SDKMessages: ${s.total_sdk_messages}`)
      console.log(`    原始类型:`, s.raw_item_types)
      console.log(`    RuntimeMsg 类型:`, s.runtime_msg_types)
      if (s.warnings.length > 0) {
        console.log(`    ⚠️  警告 (${s.warnings.length}):`)
        for (const w of s.warnings.slice(0, 10)) {
          console.log(`      - ${w}`)
        }
        if (s.warnings.length > 10) {
          console.log(`      ... 还有 ${s.warnings.length - 10} 条`)
        }
      }
      // 错误/异常摘要
      const es = s.error_summary
      if (es) {
        console.log(`\n  错误/异常:`)
        console.log(
          `    成功命令: ${es.success_commands}  |  错误命令: ${es.error_commands}  |  流式chunk: ${es.streaming_chunks}  |  静默丢弃: ${es.silently_dropped}`,
        )
        if (es.unsupported_types.length > 0) {
          console.log(`    未支持类型: ${es.unsupported_types.join(', ')}`)
        }
        if (es.unmapped_raw_types.length > 0) {
          console.log(`    未映射原始类型: ${es.unmapped_raw_types.join(', ')}`)
        }
      }
    }
  }

  console.log('\n完成.')
}

main().catch((err) => {
  console.error('Fatal error:', err)
  process.exit(1)
})
