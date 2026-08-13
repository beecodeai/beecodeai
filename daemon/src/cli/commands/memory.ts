import { readFileSync } from 'node:fs'
import type { Command } from 'commander'
import { output, requireAgentId, requireTaskId, serverApiCall, withErrorHandling } from '../shared'

interface MemoryListState {
  affected_memory_ids?: number[]
  effective_context: { capacity_chars: number; used_chars: number }
  memories: Array<{
    id: number
    content: string
    maintained_by: 'human' | 'agent'
    last_activated_at: number
    status: 'active' | 'overflow' | 'forgotten'
    rank: number | null
    content_chars: number
  }>
}

function collect(value: string, previous: string[] = []): string[] {
  return previous.concat(value)
}

function escapeXml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => {
    const escaped: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&apos;',
      '"': '&quot;',
    }
    return escaped[character]
  })
}

export function parseMemoryIds(value: string | string[]): number[] {
  const values = Array.isArray(value) ? value : [value]
  if (values.length === 0 || values.some((item) => !/^\d+(,\d+)*$/.test(item))) {
    throw new Error('Memory ID 必须使用逗号分隔，例如 12,27')
  }
  const ids = values.flatMap((item) => item.split(',').map(Number))
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw new Error('Memory ID 必须是正整数')
  }
  if (new Set(ids).size !== ids.length) throw new Error('Memory ID 不能重复')
  return ids
}

export function formatMemoryListXml(rawState: unknown): string {
  const state = rawState as MemoryListState
  const affected = state.affected_memory_ids
  const affectedAttribute = affected ? ` affected_memory_ids="${affected.join(',')}"` : ''
  const lines = [
    `<memory_list capacity_chars="${state.effective_context.capacity_chars}" used_chars="${state.effective_context.used_chars}"${affectedAttribute}>`,
  ]
  for (const memory of state.memories) {
    const rank = memory.rank === null ? '' : ` rank="${memory.rank}"`
    lines.push(
      `  <memory id="${memory.id}"${rank} status="${memory.status}" maintained_by="${memory.maintained_by}" content_chars="${memory.content_chars}" last_activated_at="${memory.last_activated_at}">`,
    )
    for (const contentLine of escapeXml(memory.content).split('\n')) {
      lines.push(`    ${contentLine}`)
    }
    lines.push('  </memory>')
  }
  lines.push('</memory_list>')
  return lines.join('\n')
}

function agentMutationParams(): {
  agent_id: string
  author_type: 'agent'
  author_id: string
  author_task_id: string
} {
  const agentId = requireAgentId()
  return {
    agent_id: agentId,
    author_type: 'agent',
    author_id: agentId,
    author_task_id: requireTaskId(),
  }
}

function printMemoryState(result: unknown): void {
  output(result, (data) => console.log(formatMemoryListXml(data)))
}

export function registerMemoryCommands(program: Command): void {
  const memory = program.command('memory').description('维护当前 Agent 的长期记忆')

  memory
    .command('list')
    .description('列出当前 Agent 的全部有效和 overflow Memory')
    .action(
      withErrorHandling(async () => {
        const result = await serverApiCall('memory/list', {
          agent_id: requireAgentId(),
          include_forgotten: false,
        })
        printMemoryState(result)
      }),
    )

  memory
    .command('add')
    .description('新增一条或多条 Memory')
    .option('--content <text>', 'Memory 正文（可重复）', collect, [])
    .option('--content-file <path>', '从 UTF-8 文件读取 Memory 正文（可重复）', collect, [])
    .action(
      withErrorHandling(async (opts: { content: string[]; contentFile: string[] }) => {
        const contents = [
          ...opts.content,
          ...opts.contentFile.map((path) => readFileSync(path, 'utf8')),
        ]
        if (contents.length === 0) {
          throw new Error('至少提供一个 --content 或 --content-file')
        }
        const result = await serverApiCall('memory/add', {
          ...agentMutationParams(),
          contents,
        })
        printMemoryState(result)
      }),
    )

  memory
    .command('reinforce')
    .description('标记本任务实际使用并验证过的 Memory，刷新近期活跃度')
    .requiredOption('--id <ids>', 'Memory ID，可重复或用逗号分隔', collect)
    .action(
      withErrorHandling(async (opts: { id: string[] }) => {
        const result = await serverApiCall('memory/reinforce', {
          ...agentMutationParams(),
          ids: parseMemoryIds(opts.id),
        })
        printMemoryState(result)
      }),
    )

  memory
    .command('edit')
    .description('修订一条由 Agent 管理的 Memory')
    .requiredOption('--id <id>', 'Memory ID')
    .requiredOption('--content <text>', '修订后的完整正文')
    .action(
      withErrorHandling(async (opts: { id: string; content: string }) => {
        const ids = parseMemoryIds(opts.id)
        if (ids.length !== 1) throw new Error('memory edit 一次只能编辑一条 Memory')
        const result = await serverApiCall('memory/edit', {
          ...agentMutationParams(),
          id: ids[0],
          content: opts.content,
        })
        printMemoryState(result)
      }),
    )

  memory
    .command('forget')
    .description('把一条或多条由 Agent 管理的 Memory 移入回收区')
    .requiredOption('--id <ids>', 'Memory ID，可重复或用逗号分隔', collect)
    .action(
      withErrorHandling(async (opts: { id: string[] }) => {
        const result = await serverApiCall('memory/forget', {
          ...agentMutationParams(),
          ids: parseMemoryIds(opts.id),
        })
        printMemoryState(result)
      }),
    )
}
