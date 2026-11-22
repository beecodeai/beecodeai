import { inArray } from 'drizzle-orm'
import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { programTokens, users } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import {
  createFileAccessPaths,
  type HumanFileSigner,
  tryCanonicalFileRef,
} from './human-file-access.js'

function contentRefs(content: unknown): string[] {
  if (typeof content !== 'string' || content.length === 0) return []
  const refs = new Set<string>()
  const visit = (node: Nodes): void => {
    if (node.type === 'link' || node.type === 'image') {
      const ref = tryCanonicalFileRef(node.url)
      if (ref) refs.add(ref)
    }
    if ('children' in node) for (const child of node.children) visit(child)
  }
  visit(fromMarkdown(content))
  return [...refs]
}

/**
 * 按 userId 批量取展示名；忽略 null / 非法 id。
 *
 * 同时服务两类调用：事件作者名（authorNames）与任务负责人/创建者名（task/get）。
 */
export async function userDisplayNames(
  deps: ServerDependencies,
  userIds: readonly (number | null)[],
): Promise<Map<number, string>> {
  const ids = [
    ...new Set(
      userIds
        .filter((id): id is number => Number.isInteger(id) && Number(id) > 0)
        .map((id) => Number(id)),
    ),
  ]
  if (ids.length === 0) return new Map<number, string>()
  const found = await deps.db.orm
    .select({ id: users.id, displayName: users.displayName })
    .from(users)
    .where(inArray(users.id, ids))
  return new Map(found.map((row) => [row.id, row.displayName]))
}

function authorNames(deps: ServerDependencies, rows: readonly Record<string, unknown>[]) {
  return userDisplayNames(
    deps,
    rows.filter((row) => row.authorType === 'user').map((row) => Number(row.authorId)),
  )
}

function programTokenIds(rows: readonly Record<string, unknown>[]): number[] {
  return [
    ...new Set(
      rows
        .map((row) => row.programTokenId)
        .filter((id): id is number => Number.isInteger(id) && Number(id) > 0)
        .map((id) => Number(id)),
    ),
  ]
}

/** 程序令牌名（含已撤销）：名字是历史记录，不是秘密。 */
async function programTokenNames(
  deps: ServerDependencies,
  ids: readonly number[],
): Promise<Map<number, { name: string; ownerUserId: number }>> {
  if (ids.length === 0) return new Map()
  const rows = await deps.db.orm
    .select({
      id: programTokens.id,
      name: programTokens.name,
      ownerUserId: programTokens.ownerUserId,
    })
    .from(programTokens)
    .where(inArray(programTokens.id, [...ids]))
  return new Map(
    rows.map((row) => [row.id, { name: row.name, ownerUserId: Number(row.ownerUserId) }]),
  )
}

export async function projectHumanEvents(
  deps: ServerDependencies,
  signer: HumanFileSigner | undefined,
  rows: readonly Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const [names, tokenNames] = await Promise.all([
    authorNames(deps, rows),
    programTokenNames(deps, programTokenIds(rows)),
  ])
  return Promise.all(
    rows.map(async (row) => {
      const tokenId = Number.isInteger(row.programTokenId) ? Number(row.programTokenId) : undefined
      const token = tokenId === undefined ? undefined : tokenNames.get(tokenId)
      return {
        ...row,
        authorDisplayName:
          tokenId !== undefined
            ? (token?.name ?? null)
            : row.authorType === 'user' && Number.isInteger(row.authorId)
              ? (names.get(Number(row.authorId)) ?? null)
              : null,
        // 只有 owner 把作者名做成"可点进详情"的链接；其他人渲染纯文本。
        ...(token === undefined ? {} : { programTokenOwnerUserId: token.ownerUserId }),
        // 程序令牌没有会话，不签发文件访问链接；人类路径保持原样。
        fileAccessPaths: signer ? createFileAccessPaths(signer, contentRefs(row.content)) : [],
      }
    }),
  )
}

export async function projectHumanTask(
  signer: HumanFileSigner | undefined,
  row: Record<string, unknown>,
) {
  return {
    ...row,
    // 程序令牌没有会话，不签发文件访问链接。
    fileAccessPaths: signer ? createFileAccessPaths(signer, contentRefs(row.description)) : [],
  }
}

export async function projectHumanRpcResult(
  deps: ServerDependencies,
  signer: HumanFileSigner | undefined,
  method: string,
  value: unknown,
): Promise<unknown> {
  if (!value || typeof value !== 'object') return value
  const result = value as Record<string, unknown>
  if (method === 'comment/create')
    return 'authorType' in result ? (await projectHumanEvents(deps, signer, [result]))[0] : result
  if (method === 'task/getEvents') {
    const items = Array.isArray(result.items)
      ? await projectHumanEvents(deps, signer, result.items as Record<string, unknown>[])
      : []
    return { ...result, items }
  }
  if (
    method === 'task/get' ||
    method === 'task/getLatestRecurringInstance' ||
    method === 'task/create' ||
    method === 'task/update' ||
    method === 'task/setOwner'
  )
    return projectHumanTask(signer, result)
  return value
}
