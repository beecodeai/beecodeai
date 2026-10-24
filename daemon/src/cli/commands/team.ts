/**
 * team 子命令组 — 团队与成员/Agent 编制
 *
 * beecodeai team list
 * beecodeai team get --id <n>
 * beecodeai team create --name <name> [--description <text>]
 * beecodeai team update --id <n> [--name <name>] [--description <text>] [--owner-user-id <id>]
 * beecodeai team delete --id <n>
 * beecodeai team add-member --team-id <n> --user-id <n> [--role maintainer|member]
 * beecodeai team remove-member --team-id <n> --user-id <n>
 * beecodeai team add-agent --team-id <n> --agent-id <n>
 * beecodeai team remove-agent --team-id <n> --agent-id <n>
 */

import type { Command } from 'commander'
import { pickFields, pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, invalidParams, parsePositiveId } from '../runtime-services'

const TEAM_LIST_FIELDS = [
  'id',
  'name',
  'ownerUserId',
  'repoCount',
  'openTaskCount',
  'canGovern',
  'updatedAt',
] as const

const TEAM_MEMBER_FIELDS = ['userId', 'displayName', 'email', 'role', 'status'] as const
const TEAM_AGENT_FIELDS = [
  'agentId',
  'name',
  'computerId',
  'ownerUserId',
  'status',
  'ownerStatus',
] as const

const TEAM_DETAIL_FIELDS = [
  'id',
  'name',
  'description',
  'ownerUserId',
  'repoCount',
  'openTaskCount',
  'taskCount',
  'memberCount',
  'canGovern',
  'owner',
  'createdAt',
  'updatedAt',
] as const

function projectTeamDetail(data: unknown): Record<string, unknown> {
  const obj = data as Record<string, unknown>
  const members = Array.isArray(obj.members) ? (obj.members as Record<string, unknown>[]) : []
  const agents = Array.isArray(obj.agents) ? (obj.agents as Record<string, unknown>[]) : []
  return {
    ...pickFields(obj, TEAM_DETAIL_FIELDS),
    members: pickList(members, TEAM_MEMBER_FIELDS),
    agents: pickList(agents, TEAM_AGENT_FIELDS),
  }
}

export function registerTeamCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling } = services
  const team = addPublicCommand(program, 'team')

  team
    .command('list')
    .description('列出我可见的团队')
    .action(
      withErrorHandling(async () => {
        const result = await serverApiCall('team/list')
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          return { items: pickList(items, TEAM_LIST_FIELDS) }
        })
      }),
    )

  team
    .command('get')
    .description('获取团队详情')
    .requiredOption('--id <id>', '团队 ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('team/get', { id: opts.id })
        output(result, projectTeamDetail)
      }),
    )

  team
    .command('create')
    .description('创建团队')
    .requiredOption('--name <name>', '团队名称（1–80 字符）')
    .option('--description <text>', '团队描述')
    .action(
      withErrorHandling(async (opts: { name: string; description?: string }) => {
        const params: Record<string, unknown> = { name: opts.name }
        if (opts.description !== undefined) params.description = opts.description
        const result = await serverApiCall('team/create', params)
        output(result, projectTeamDetail)
      }),
    )

  team
    .command('update')
    .description('更新团队（改名/描述/转移负责人）')
    .requiredOption('--id <id>', '团队 ID', parsePositiveId)
    .option('--name <name>', '新名称（1–80 字符）')
    .option('--description <text>', '新描述')
    .option('--owner-user-id <id>', '转移负责人（用户 ID）', parsePositiveId)
    .action(
      withErrorHandling(
        async (opts: { id: number; name?: string; description?: string; ownerUserId?: number }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          if (opts.description !== undefined) params.description = opts.description
          if (opts.ownerUserId !== undefined) params.ownerUserId = opts.ownerUserId
          if (Object.keys(params).length === 1) throw invalidParams('没有要更新的字段')
          const result = await serverApiCall('team/update', params)
          output(result, projectTeamDetail)
        },
      ),
    )

  team
    .command('delete')
    .description('删除团队（无代码库、无任务含已关闭）')
    .requiredOption('--id <id>', '团队 ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('team/delete', { id: opts.id })
        output(result, (data) => pickFields(data as Record<string, unknown>, ['deleted']))
      }),
    )

  team
    .command('add-member')
    .description('添加团队成员')
    .requiredOption('--team-id <id>', '团队 ID', parsePositiveId)
    .requiredOption('--user-id <id>', '用户 ID', parsePositiveId)
    .option('--role <role>', '角色（maintainer | member）', 'member')
    .action(
      withErrorHandling(async (opts: { teamId: number; userId: number; role: string }) => {
        const result = await serverApiCall('team/addMember', {
          teamId: opts.teamId,
          userId: opts.userId,
          role: opts.role,
        })
        output(result, (data) =>
          pickFields(data as Record<string, unknown>, ['teamId', 'userId', 'role']),
        )
      }),
    )

  team
    .command('remove-member')
    .description('移除团队成员')
    .requiredOption('--team-id <id>', '团队 ID', parsePositiveId)
    .requiredOption('--user-id <id>', '用户 ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { teamId: number; userId: number }) => {
        const result = await serverApiCall('team/removeMember', {
          teamId: opts.teamId,
          userId: opts.userId,
        })
        output(result, (data) => pickFields(data as Record<string, unknown>, ['removed']))
      }),
    )

  team
    .command('add-agent')
    .description('添加自己的 Agent 到团队')
    .requiredOption('--team-id <id>', '团队 ID', parsePositiveId)
    .requiredOption('--agent-id <id>', 'Agent ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { teamId: number; agentId: number }) => {
        const result = await serverApiCall('team/addAgent', {
          teamId: opts.teamId,
          agentId: opts.agentId,
        })
        output(result, (data) =>
          pickFields(data as Record<string, unknown>, ['teamId', 'agentId', 'added']),
        )
      }),
    )

  team
    .command('remove-agent')
    .description('从团队移除 Agent（自己的；owner/超管可移除他人）')
    .requiredOption('--team-id <id>', '团队 ID', parsePositiveId)
    .requiredOption('--agent-id <id>', 'Agent ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { teamId: number; agentId: number }) => {
        const result = await serverApiCall('team/removeAgent', {
          teamId: opts.teamId,
          agentId: opts.agentId,
        })
        output(result, (data) =>
          pickFields(data as Record<string, unknown>, ['teamId', 'agentId', 'removed']),
        )
      }),
    )
}
