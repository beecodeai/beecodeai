import { readFileSync } from 'node:fs'
import type { Command } from 'commander'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, parsePositiveId } from '../runtime-services'

type MemoryScope = 'agent' | 'repo'
interface MemoryListState {
  effectiveContexts: Partial<Record<MemoryScope, { capacityTokens: number; usedTokens: number }>>
  items: Array<{
    id: number
    scope: MemoryScope
    name: string | null
    content: string
    version: number
    usedTaskCount: number
    lastActivatedAt: number
    status: 'active' | 'overflow' | 'forgotten'
    rank: number | null
    contentTokens: number
    reinforceNotes: Array<{ taskId: number; note: string; agentId: number; createdAt: number }>
  }>
}
interface MemoryMutationReceipt {
  affectedMemoryIds: number[]
}
interface MemoryReinforceRecord {
  memoryId: number
  taskId: number
  agentId: number
  note: string
  createdAt: number
}

function collect(value: string, previous: string[] = []): string[] {
  return previous.concat(value)
}
function parseScope(value: string): MemoryScope {
  if (value !== 'agent' && value !== 'repo') throw new Error('Memory scope 必须是 agent 或 repo')
  return value
}
function escapeXml(value: string): string {
  return value.replace(
    /[&<>'"]/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        "'": '&apos;',
        '"': '&quot;',
      })[character] as string,
  )
}

export function parseMemoryIds(value: string | string[]): number[] {
  const values = Array.isArray(value) ? value : [value]
  if (values.length === 0 || values.some((item) => !/^\d+(,\d+)*$/.test(item))) {
    throw new Error('Memory ID 必须使用逗号分隔，例如 12,27')
  }
  const ids = values.flatMap((item) => item.split(',').map(Number))
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0))
    throw new Error('Memory ID 必须是正整数')
  if (new Set(ids).size !== ids.length) throw new Error('Memory ID 不能重复')
  return ids
}

export function formatMemoryListXml(rawState: unknown): string {
  const state = rawState as MemoryListState
  const lines = ['<memory_list>']
  for (const scope of ['agent', 'repo'] as const) {
    const context = state.effectiveContexts[scope]
    if (!context) continue
    lines.push(
      `  <memory_scope scope="${scope}" capacityTokens="${context.capacityTokens}" usedTokens="${context.usedTokens}">`,
    )
    for (const memory of state.items.filter((item) => item.scope === scope)) {
      const rank = memory.rank === null ? '' : ` rank="${memory.rank}"`
      const name = memory.name === null ? '' : ` name="${escapeXml(memory.name)}"`
      lines.push(
        `    <memory id="${memory.id}"${name}${rank} version="${memory.version}" status="${memory.status}" usedTaskCount="${memory.usedTaskCount}" contentTokens="${memory.contentTokens}" lastActivatedAt="${memory.lastActivatedAt}">`,
      )
      for (const contentLine of escapeXml(memory.content).split('\n'))
        lines.push(`      ${contentLine}`)
      for (const note of memory.reinforceNotes)
        lines.push(
          `      <reinforce task="${note.taskId}" agentId="${note.agentId}" createdAt="${note.createdAt}">${escapeXml(note.note)}</reinforce>`,
        )
      lines.push('    </memory>')
    }
    lines.push('  </memory_scope>')
  }
  lines.push('</memory_list>')
  return lines.join('\n')
}
export function formatMemoryMutationXml(rawReceipt: unknown): string {
  const receipt = rawReceipt as MemoryMutationReceipt
  return `<memory_mutation affectedMemoryIds="${receipt.affectedMemoryIds.join(',')}" />`
}
export function formatMemoryReinforceXml(rawRecord: unknown): string {
  const record = rawRecord as MemoryReinforceRecord
  return `<memory_reinforce memoryId="${record.memoryId}" taskId="${record.taskId}" agentId="${record.agentId}" createdAt="${record.createdAt}">\n  ${escapeXml(record.note)}\n</memory_reinforce>`
}

function agentReadParams(services: CliCommandServices): {
  authorType: 'agent'
  authorId: number
  authorTaskId?: number
} {
  const taskId = services.getAuthorTaskId()
  return {
    authorType: 'agent',
    authorId: services.requireAgentId(),
    ...(taskId === null ? {} : { authorTaskId: taskId }),
  }
}
function agentMutationParams(services: CliCommandServices): {
  authorType: 'agent'
  authorId: number
  authorTaskId: number
} {
  return {
    authorType: 'agent',
    authorId: services.requireAgentId(),
    authorTaskId: services.requireTaskId(),
  }
}
function printMemoryList(result: unknown, services: CliCommandServices): void {
  services.output(result, (data) => services.write(formatMemoryListXml(data)))
}
function printMemoryMutation(result: unknown, services: CliCommandServices): void {
  services.output(result, (data) => services.write(formatMemoryMutationXml(data)))
}
function printMemoryReinforce(result: unknown, services: CliCommandServices): void {
  services.output(result, (data) => services.write(formatMemoryReinforceXml(data)))
}

export function registerMemoryCommands(program: Command, services: CliCommandServices): void {
  const { serverApiCall, withErrorHandling } = services
  const memory = addPublicCommand(program, 'memory')

  memory
    .command('list')
    .description('列出 Agent Memory 与当前 Repo Memory，包括 active 和 overflow')
    .option('--scope <scope>', '只查看 Agent Memory 或 Repo Memory')
    .option('--repo <repoId>', '查看指定仓库的 Repo Memory')
    .option('--pool <poolId>', '查看指定记忆池的 Agent Memory（只能是自己拥有的池）')
    .action(
      withErrorHandling(async (opts: { scope?: string; repo?: string; pool?: string }) => {
        const scope = opts.scope === undefined ? undefined : parseScope(opts.scope)
        if (opts.repo !== undefined && scope === 'agent')
          throw new Error('--repo 不能与 --scope agent 同时使用')
        if (opts.pool !== undefined && scope === 'repo')
          throw new Error('--pool 不能与 --scope repo 同时使用')
        const effectiveScope = opts.pool !== undefined ? 'agent' : scope
        const result = await serverApiCall('memory/list', {
          ...agentReadParams(services),
          ...(effectiveScope === undefined && opts.repo === undefined
            ? {}
            : { scopes: [opts.repo === undefined ? effectiveScope : 'repo'] }),
          ...(opts.repo === undefined ? {} : { repoId: parsePositiveId(opts.repo) }),
          ...(opts.pool === undefined ? {} : { memoryPoolId: parsePositiveId(opts.pool) }),
        })
        printMemoryList(result, services)
      }),
    )

  memory
    .command('add')
    .description('新增 Memory；必须显式选择 Agent Memory 或 Repo Memory')
    .requiredOption('--scope <scope>', '选择写入 Agent Memory 或 Repo Memory', parseScope)
    .option('--repo <repoId>', '写入指定仓库的 Repo Memory（配合 --scope repo）')
    .option('--pool <poolId>', '写入指定记忆池的 Agent Memory（配合 --scope agent）')
    .requiredOption('--name <name>', '主张式短句，最多 20 tokens')
    .option(
      '--content <text>',
      'Memory 正文，最多 140 tokens（可重复）；引用用 markdown 链接，如 [#1](mention://task/1)',
      collect,
      [],
    )
    .option(
      '--content-file <path>',
      '从 UTF-8 文件读取 Memory 正文，单条最多 140 tokens（可重复）',
      collect,
      [],
    )
    .action(
      withErrorHandling(
        async (opts: {
          scope: MemoryScope
          repo?: string
          pool?: string
          name: string
          content: string[]
          contentFile: string[]
        }) => {
          const contents = [
            ...opts.content,
            ...opts.contentFile.map((path) => readFileSync(path, 'utf8')),
          ]
          if (contents.length === 0) throw new Error('至少提供一个 --content 或 --content-file')
          if (opts.repo !== undefined && opts.scope === 'agent')
            throw new Error('--repo 不能与 --scope agent 同时使用')
          if (opts.pool !== undefined && opts.scope === 'repo')
            throw new Error('--pool 不能与 --scope repo 同时使用')
          const result = await serverApiCall('memory/add', {
            ...agentMutationParams(services),
            scope: opts.scope,
            ...(opts.repo === undefined ? {} : { repoId: parsePositiveId(opts.repo) }),
            ...(opts.pool === undefined ? {} : { memoryPoolId: parsePositiveId(opts.pool) }),
            name: opts.name,
            contents,
          })
          printMemoryMutation(result, services)
        },
      ),
    )

  memory
    .command('reinforce')
    .description('为以后的自己记录一条 Memory 的应用 cue，并刷新近期活跃度')
    .requiredOption('--id <id>', 'Memory ID')
    .requiredOption('--note <note>', 'cue：现场信号/新情境差异→触发边界→改变的决定，最多 24 tokens')
    .action(
      withErrorHandling(async (opts: { id: string; note: string }) => {
        const result = await serverApiCall('memory/reinforce', {
          ...agentMutationParams(services),
          id: parsePositiveId(opts.id),
          note: opts.note,
        })
        printMemoryReinforce(result, services)
      }),
    )

  memory
    .command('edit')
    .description('修订正文，或在 Agent/Repo Memory 间及跨仓库移动一条 Memory')
    .requiredOption('--id <id>', 'Memory ID')
    .option('--if-version <version>', 'Memory 当前 version（先运行 beecodeai memory list 查看）')
    .option('--name <name>', '主张式短句，最多 20 tokens')
    .option(
      '--content <text>',
      '修订后的完整正文，最多 140 tokens；引用用 markdown 链接，如 [#1](mention://task/1)',
    )
    .option('--scope <scope>', '移动到 Agent Memory 或 Repo Memory', parseScope)
    .option('--repo <repoId>', '移动到指定仓库的 Repo Memory')
    .option('--pool <poolId>', '移动到指定记忆池的 Agent Memory（只能是自己拥有的池）')
    .action(
      withErrorHandling(
        async (opts: {
          id: string
          ifVersion?: string
          name?: string
          content?: string
          scope?: MemoryScope
          repo?: string
          pool?: string
        }) => {
          const ids = parseMemoryIds(opts.id)
          if (ids.length !== 1) throw new Error('memory edit 一次只能编辑一条 Memory')
          if (opts.ifVersion === undefined)
            throw new Error(
              'memory edit 需要 --if-version <version>；先运行 beecodeai memory list 取 version',
            )
          if (
            opts.name === undefined &&
            opts.content === undefined &&
            opts.scope === undefined &&
            opts.repo === undefined &&
            opts.pool === undefined
          )
            throw new Error('至少提供 --name、--content、--scope、--repo 或 --pool')
          if (opts.repo !== undefined && opts.scope === 'agent')
            throw new Error('--repo 不能与 --scope agent 同时使用')
          if (opts.pool !== undefined && opts.scope === 'repo')
            throw new Error('--pool 不能与 --scope repo 同时使用')
          const result = await serverApiCall('memory/edit', {
            ...agentMutationParams(services),
            id: ids[0],
            ifVersion: parsePositiveId(opts.ifVersion as string),
            ...(opts.name === undefined ? {} : { name: opts.name }),
            ...(opts.content === undefined ? {} : { content: opts.content }),
            ...(opts.scope === undefined ? {} : { scope: opts.scope }),
            ...(opts.repo === undefined ? {} : { repoId: parsePositiveId(opts.repo) }),
            ...(opts.pool === undefined ? {} : { memoryPoolId: parsePositiveId(opts.pool) }),
          })
          printMemoryMutation(result, services)
        },
      ),
    )

  memory
    .command('forget')
    .description('把一条或多条 Memory 移入回收区')
    .requiredOption('--id <ids>', 'Memory ID，可重复或用逗号分隔', collect)
    .action(
      withErrorHandling(async (opts: { id: string[] }) => {
        const result = await serverApiCall('memory/forget', {
          ...agentMutationParams(services),
          ids: parseMemoryIds(opts.id),
        })
        printMemoryMutation(result, services)
      }),
    )
}
