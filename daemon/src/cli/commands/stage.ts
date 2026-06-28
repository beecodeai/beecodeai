/**
 * stage 子命令组 — Stage 管理
 *
 * beecodeai stage list
 * beecodeai stage get --id <slug>
 * beecodeai stage create --id <slug> [--auto-comment <text>]
 * beecodeai stage update --id <slug> [--auto-comment <text>]
 *
 * mentioned_agent_ids 由后端从 auto_comment 中自动提取，CLI 无需传入。
 *
 * Stage 返回字段：id, auto_comment, mentioned_agent_ids, created_at, updated_at
 */

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import { apiCall, output, withErrorHandling } from '../shared'

export const STAGE_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  {
    header: 'AUTO_COMMENT',
    key: 'auto_comment',
    format: (v: unknown) => (v ? String(v) : '-'),
  },
  {
    header: 'MENTIONS',
    key: 'mentioned_agent_ids',
    format: (v: unknown) => (Array.isArray(v) && v.length > 0 ? v.join(', ') : '-'),
  },
  {
    header: 'BOSS_ONLY',
    key: 'boss_only',
    format: (v: unknown) => (v ? '✓' : '-'),
  },
  { header: 'UPDATED', key: 'updated_at', format: (v: unknown) => formatTimestamp(v) },
]

export const STAGE_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['auto_comment', '自动评论'],
  ['mentioned_agent_ids', '@Agent'],
  ['boss_only', '仅限Boss'],
  ['created_at', '创建时间'],
  ['updated_at', '更新时间'],
]

export function registerStageCommands(program: Command): void {
  const stage = program.command('stage').description('Stage 管理')

  // stage list
  stage
    .command('list')
    .description('列出所有 Stage（按 id 字母序）')
    .action(
      withErrorHandling(async () => {
        const result = await apiCall('stage/list')
        output(result, (data) => {
          formatTable(data as Record<string, unknown>[], STAGE_LIST_COLUMNS)
        })
      }),
    )

  // stage get
  stage
    .command('get')
    .description('获取 Stage 详情')
    .requiredOption('--id <slug>', 'Stage ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await apiCall('stage/get', { id: opts.id })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, STAGE_DETAIL_FIELDS)
        })
      }),
    )

  // stage create
  stage
    .command('create')
    .description('创建 Stage')
    .requiredOption('--id <slug>', 'Stage ID')
    .option('--auto-comment <text>', '自动评论（进入此阶段时自动发送）')
    .option('--boss-only', '仅限 Boss（human）切换到此阶段')
    .action(
      withErrorHandling(async (opts: { id: string; autoComment?: string; bossOnly?: boolean }) => {
        const params: Record<string, unknown> = { id: opts.id }
        if (opts.autoComment !== undefined) params.auto_comment = opts.autoComment
        if (opts.bossOnly !== undefined) params.boss_only = opts.bossOnly
        const result = await apiCall('stage/create', params)
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, STAGE_DETAIL_FIELDS)
        })
      }),
    )

  // stage update
  stage
    .command('update')
    .description('更新 Stage')
    .requiredOption('--id <slug>', 'Stage ID')
    .option('--auto-comment <text>', '自动评论（进入此阶段时自动发送）')
    .option('--boss-only', '仅限 Boss（human）切换到此阶段')
    .action(
      withErrorHandling(async (opts: { id: string; autoComment?: string; bossOnly?: boolean }) => {
        const params: Record<string, unknown> = { id: opts.id }
        if (opts.autoComment !== undefined) params.auto_comment = opts.autoComment
        if (opts.bossOnly !== undefined) params.boss_only = opts.bossOnly
        const result = await apiCall('stage/update', params)
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, STAGE_DETAIL_FIELDS)
        })
      }),
    )
}
