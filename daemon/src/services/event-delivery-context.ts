import { join } from 'node:path'
import { extractMentionedCredentialIds, extractMentionedRepoIds } from '../utils/markdown-mentions'

export interface CredentialPromptMetadata {
  credentialId: number
  name: string
  instructions: string
  envKeys: string[]
  files: Array<{ name: string }>
}

export interface ReferencedRepoPromptMetadata {
  id: number
  gitUrl: string | null
  branch: string | null
  description: string | null
}

export interface EventDeliveryContext {
  agentNames?: ReadonlyMap<number, string>
  credentials: ReadonlyMap<number, string>
  referencedRepos: ReadonlyMap<number, string>
  repoCredentials?: ReadonlyMap<number, readonly number[]>
}

export function formatMentionedDeliveryContext(
  content: string,
  context?: EventDeliveryContext,
): string {
  if (!context) return ''
  const credentialIds = new Set(extractMentionedCredentialIds(content))
  const repoIds = extractMentionedRepoIds(content)
  for (const repoId of repoIds) {
    for (const credentialId of context.repoCredentials?.get(repoId) ?? []) {
      credentialIds.add(credentialId)
    }
  }
  return [
    ...[...credentialIds]
      .map((credentialId) => context.credentials.get(credentialId))
      .filter((node): node is string => Boolean(node)),
    ...repoIds
      .map((repoId) => context.referencedRepos.get(repoId))
      .filter((node): node is string => Boolean(node)),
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

export function formatCredentialContext(input: {
  credential: CredentialPromptMetadata
  root: string
  sessionId: number
}): string {
  const { credential } = input
  const credentialRoot = join(input.root, String(input.sessionId), String(credential.credentialId))
  const envPath = join(credentialRoot, 'credential.env')
  const fileNodes = credential.files
    .map(
      (file) =>
        `<file name="${escapeXml(file.name)}" path="${escapeXml(join(credentialRoot, 'files', file.name))}"/>`,
    )
    .join('\n')
  const hints = [
    '禁止将密钥写入代码、日志，或提交到代码库。',
    credential.files.length > 0
      ? '文件类凭证请让消费程序直接读取上述文件路径，不要 source 或注入环境变量。'
      : `如果要让框架自动加载，执行:\n  cp ${envPath} .env.local （先确认 .env.local 在 .gitignore 中）`,
  ]

  return [
    `<credential id="${credential.credentialId}" name="${escapeXml(credential.name)}">`,
    `<instructions>${cdata(credential.instructions)}</instructions>`,
    `<env-file>${escapeXml(envPath)}</env-file>`,
    `<env-vars>${escapeXml(credential.envKeys.join(', ') || '(空)')}</env-vars>`,
    credential.files.length > 0 ? `<files>\n${fileNodes}\n</files>` : '',
    cdata(hints.join('\n')),
    '</credential>',
  ]
    .filter(Boolean)
    .join('\n')
}

export interface CredentialCatalogMeta {
  credentialId: number
  scope: 'repo' | 'personal' | 'task'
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

export function formatCredentialError(credentialId: number, error: string): string {
  return `<credential id="${credentialId}">\n<error>${cdata(error)}</error>\n</credential>`
}

export function formatReferencedRepoContext(input: {
  repo: ReferencedRepoPromptMetadata
  path?: string
  instructions?: string
}): string {
  const { repo } = input
  return [
    `<referenced-repo id="${repo.id}">`,
    input.path ? `<path>${escapeXml(input.path)}</path>` : '',
    repo.gitUrl ? `<git-url>${escapeXml(repo.gitUrl)}</git-url>` : '',
    repo.branch ? `<branch>${escapeXml(repo.branch)}</branch>` : '',
    repo.description ? `<description>${cdata(repo.description)}</description>` : '',
    `<instructions>${cdata(input.instructions ?? '此代码库为只读引用，用于查看代码。使用 Read 工具读取文件。如需修改此代码库，请在对应代码库中创建独立任务跟进。')}</instructions>`,
    '</referenced-repo>',
  ]
    .filter(Boolean)
    .join('\n')
}

export function formatReferencedRepoError(repoId: number, error: string): string {
  return `<referenced-repo id="${repoId}">\n<error>${cdata(error)}</error>\n</referenced-repo>`
}
