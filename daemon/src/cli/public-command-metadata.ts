import type { Command } from 'commander'

export const PUBLIC_COMMAND_DEFINITIONS = [
  { name: 'daemon', description: '管理 daemon 服务' },
  { name: 'repo', description: '项目管理' },
  { name: 'task', description: '任务管理' },
  { name: 'comment', description: '评论管理' },
  { name: 'pr', description: 'Pull Request 管理' },
  { name: 'agent', description: 'Agent 管理' },
  { name: 'session', description: 'Session 管理' },
  { name: 'attachment', description: '附件管理' },
  { name: 'workfile', description: '工作区文件实时引用' },
  { name: 'credential', description: 'Credential 管理' },
  { name: 'heavy', description: '管理 heavy workload（由本机 Daemon 执行）' },
  { name: 'model-provider', description: '模型供应商管理' },
  { name: 'memory', description: '维护长期记忆（记录 / 审批 / 查询 / 删除）' },
  { name: 'collection', description: '项目分组管理' },
  { name: 'runtime', description: 'Runtime 管理' },
  { name: 'usage', description: '生成本机 Runtime 用量报告' },
  { name: 'audit', description: '审计日志查询（仅超管）' },
] as const

export type PublicCommandName = (typeof PUBLIC_COMMAND_DEFINITIONS)[number]['name']

const definitionByName = new Map(PUBLIC_COMMAND_DEFINITIONS.map((entry) => [entry.name, entry]))

export function getPublicCommandDefinition(name: PublicCommandName) {
  const definition = definitionByName.get(name)
  if (!definition) throw new Error(`Unknown public command: ${name}`)
  return definition
}

export function addPublicCommand(program: Command, name: PublicCommandName): Command {
  const definition = getPublicCommandDefinition(name)
  return program.command(definition.name).description(definition.description)
}
