import {
  extractMentionedCredentialIds,
  extractMentionedRepoIds,
  extractMentionedWorkfileRefs,
} from '../utils/markdown-mentions'

export interface ReferencedRepoPromptMetadata {
  id: number
  gitUrl: string | null
  branch: string | null
  description: string | null
}

export interface EventDeliveryContext {
  agentNames?: ReadonlyMap<number, string>
  userNames?: ReadonlyMap<number, string>
  /** 程序令牌名（含已撤销）：时间线署名"令牌名（程序）"。 */
  programTokenNames?: ReadonlyMap<number, string>
  /** 本会话投递事件引用到的任务标题；用于把 related/from-task 渲染成可读引用。 */
  taskTitles?: ReadonlyMap<number, string>
  /** workfile ref → 本机绝对路径；只对“本任务 + 本机 + 未关闭”的行下发，缺省不补路径。 */
  workfiles?: ReadonlyMap<string, string>
  ownerUserId?: number | null
  creatorUserId?: number | null
  /**
   * 任务当前在岗（active）Agent；随每页 catch-up 刷新。
   * mention-targets 的「单 Agent 隐式 @」与 reply-reminder 共用这一份事实，
   * 不能用会话启动时的快照——成员中途变化后快照会一直过期（task 44435）。
   */
  agentIds: number[]
  credentials: ReadonlyMap<number, string>
  referencedRepos: ReadonlyMap<number, string>
}

export function formatMentionedDeliveryContext(
  content: string,
  context?: EventDeliveryContext,
): string {
  if (!context) return ''
  const credentialIds = new Set(extractMentionedCredentialIds(content))
  const repoIds = extractMentionedRepoIds(content)
  // workfile 只给「本任务 + 本机 + 未关闭」的行下发路径；没有路径就不输出节点，
  // 消息正文（content）原样不动。
  const workfileNodes = extractMentionedWorkfileRefs(content).flatMap((ref) => {
    const path = context.workfiles?.get(ref)
    return path ? [`<workfile ref="${escapeXml(ref)}" path="${escapeXml(path)}" />`] : []
  })
  return [
    ...[...credentialIds]
      .map((credentialId) => context.credentials.get(credentialId))
      .filter((node): node is string => Boolean(node)),
    ...repoIds
      .map((repoId) => context.referencedRepos.get(repoId))
      .filter((node): node is string => Boolean(node)),
    ...workfileNodes,
  ].join('\n')
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&apos;',
    }
    return entities[character] ?? character
  })
}

function cdata(value: string): string {
  return `<![CDATA[${value.replace(/]]>/g, ']]]]><![CDATA[>')}]]>`
}

export interface CredentialCatalogMeta {
  credentialId: number
  scope: 'team' | 'personal' | 'task'
  source: 'auto' | 'declared' | 'personal' | 'task-scoped'
  name: string
  description: string
  instructions: string
  envKeys: string[]
  files: string[]
}

/**
 * 目标 C 的提示词凭证节点：只有元数据（名称/说明/环境变量名/文件名），没有密钥与落盘路径；
 * 需要使用时由 Agent 执行 credential use，路径在该命令输出里给。
 */
export function formatCredentialAvailableContext(credential: CredentialCatalogMeta): string {
  const fileNodes = credential.files
    .map((name) => '<file name="' + escapeXml(name) + '"/>')
    .join('\n')
  return [
    '<credential id="' +
      credential.credentialId +
      '" name="' +
      escapeXml(credential.name) +
      '" scope="' +
      credential.scope +
      '" source="' +
      credential.source +
      '">',
    credential.description
      ? '<description>' + cdata(credential.description) + '</description>'
      : '',
    '<instructions>' + cdata(credential.instructions) + '</instructions>',
    '<env-vars>' + escapeXml(credential.envKeys.join(', ') || '(空)') + '</env-vars>',
    credential.files.length > 0 ? '<files>\n' + fileNodes + '\n</files>' : '',
    cdata('需要时执行: beecodeai credential use --id ' + credential.credentialId),
    '</credential>',
  ]
    .filter(Boolean)
    .join('\n')
}

const REFERENCED_REPO_READ_INSTRUCTIONS =
  '此代码库为只读引用，用于查看代码。使用 Read 工具读取文件。如需修改此代码库，请在对应代码库中创建独立任务跟进。'

/** 未物化的 git 引用库：给按需取用命令，而不是一个不存在的路径。 */
function referencedRepoOnDemandInstructions(repoId: number): string {
  return `此代码库为只读引用，尚未取用。需要查看代码时执行: beecodeai repo use --id ${repoId}；命令返回实际路径后使用 Read 工具读取文件。如需修改此代码库，请在对应代码库中创建独立任务跟进。`
}

export function formatReferencedRepoContext(input: {
  repo: ReferencedRepoPromptMetadata
  path?: string
  instructions?: string
}): string {
  const { repo } = input
  const defaultInstructions = input.path
    ? REFERENCED_REPO_READ_INSTRUCTIONS
    : referencedRepoOnDemandInstructions(repo.id)
  return [
    `<referenced-repo id="${repo.id}">`,
    input.path ? `<path>${escapeXml(input.path)}</path>` : '',
    repo.gitUrl ? `<git-url>${escapeXml(repo.gitUrl)}</git-url>` : '',
    repo.branch ? `<branch>${escapeXml(repo.branch)}</branch>` : '',
    repo.description ? `<description>${cdata(repo.description)}</description>` : '',
    `<instructions>${cdata(input.instructions ?? defaultInstructions)}</instructions>`,
    '</referenced-repo>',
  ]
    .filter(Boolean)
    .join('\n')
}

export function formatReferencedRepoError(repoId: number, error: string): string {
  return `<referenced-repo id="${repoId}">\n<error>${cdata(error)}</error>\n</referenced-repo>`
}
