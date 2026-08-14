import { isAbsolute } from 'node:path'
import { z } from 'zod'
import {
  assertComputer,
  sql as db,
  getRow,
  stamp as now,
  objectNotFound,
  parse,
  type Register,
  repoRow,
  strict,
} from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { mapSqliteError } from './sqlite-errors.js'

function validateGitUrl(url: string): string | null {
  if (url.startsWith('-')) return `gitUrl cannot start with "-": ${url}`
  if (url.startsWith('/')) return null
  const allowedSchemes = ['https://', 'http://', 'git@', 'ssh://', 'git://', 'file://']
  if (!allowedSchemes.some((scheme) => url.startsWith(scheme)))
    return `Unsupported gitUrl format. Allowed: ${allowedSchemes.join(', ')}, or an absolute path`
  return null
}

const repoCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
      repoType: z.enum(['git', 'local_path']),
      computerId: z.string().nullable().optional(),
      gitUrl: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      localPath: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      subdirectory: z.string().nullable().optional(),
      allowInitScript: z.boolean().optional(),
      initSh: z.string().nullable().optional(),
      workdirCacheJson: z.string().nullable().optional(),
      credentialIds: z.array(z.string()).optional(),
    }),
    raw,
  )
  const sqlite = db(ctx)
  if (p.repoType === 'git') {
    if (!p.gitUrl || p.computerId || p.localPath)
      throw new RpcError(
        'InvalidParams',
        'Git repo requires gitUrl and forbids computerId/localPath',
      )
    const urlError = validateGitUrl(p.gitUrl)
    if (urlError) throw new RpcError('InvalidParams', urlError)
  } else {
    if (
      !p.computerId ||
      !p.localPath ||
      (!isAbsolute(p.localPath) && !p.localPath.startsWith('~/')) ||
      p.gitUrl
    )
      throw new RpcError(
        'InvalidParams',
        'localPath repo requires computerId and absolute/~ path, and forbids gitUrl',
      )
    assertComputer(sqlite, p.computerId)
  }
  for (const cid of new Set(p.credentialIds ?? []))
    if (!getRow(sqlite, 'credentials', cid)) objectNotFound('credential', cid)
  const t = now()
  try {
    sqlite
      .prepare('INSERT INTO repos VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        p.id,
        p.repoType,
        p.computerId ?? null,
        p.gitUrl ?? null,
        p.branch ?? 'main',
        p.localPath ?? null,
        p.description ?? null,
        p.subdirectory ?? null,
        p.allowInitScript ? 1 : 0,
        p.initSh ?? null,
        p.workdirCacheJson ?? null,
        JSON.stringify([...new Set(p.credentialIds ?? [])]),
        t,
        t,
      )
  } catch (e) {
    throw mapSqliteError(e)
  }
  return repoRow(getRow(sqlite, 'repos', p.id) as Record<string, unknown>)
}
const repoList: RpcHandler = async (ctx, raw) => {
  parse(strict({}), raw)
  return {
    items: db(ctx)
      .prepare("SELECT * FROM repos WHERE repoType<>'systemTest' ORDER BY id")
      .all()
      .map((value) => {
        const r = value as Record<string, unknown>
        return {
          ...repoRow(r),
          initSource: r.initSh === null ? 'repo_file' : 'database',
          workdirCacheSource: r.workdirCacheJson === null ? 'repo_file' : 'database',
        }
      }),
  }
}
const repoGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  const r = getRow(db(ctx), 'repos', p.id)
  if (!r || r.repoType === 'systemTest') objectNotFound('repo', p.id)
  return repoRow(r)
}
const repoUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      id: z.string(),
      repoType: z.string().optional(),
      computerId: z.string().nullable().optional(),
      localPath: z.string().nullable().optional(),
      gitUrl: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      subdirectory: z.string().nullable().optional(),
      allowInitScript: z.boolean().optional(),
      initSh: z.string().nullable().optional(),
      workdirCacheJson: z.string().nullable().optional(),
      credentialIds: z.array(z.string()).optional(),
    }),
    raw,
  )
  if (p.repoType !== undefined || p.computerId !== undefined || p.localPath !== undefined)
    throw new RpcError('ImmutableField', 'Repo identity is immutable')
  const sqlite = db(ctx)
  const existing = getRow(sqlite, 'repos', p.id)
  if (!existing) objectNotFound('repo', p.id)
  const effectiveGitUrl = p.gitUrl !== undefined ? p.gitUrl : existing.gitUrl
  if (existing.repoType === 'git' && effectiveGitUrl) {
    const urlError = validateGitUrl(String(effectiveGitUrl))
    if (urlError) throw new RpcError('InvalidParams', urlError)
  }
  const keys = [
    'gitUrl',
    'branch',
    'description',
    'subdirectory',
    'initSh',
    'workdirCacheJson',
  ] as const
  const sets: string[] = []
  const vals: unknown[] = []
  for (const k of keys)
    if (p[k] !== undefined) {
      sets.push(`${k}=?`)
      vals.push(k === 'branch' && p[k] === null ? 'main' : p[k])
    }
  if (p.allowInitScript !== undefined) {
    sets.push('allowInitScript=?')
    vals.push(p.allowInitScript ? 1 : 0)
  }
  if (p.credentialIds !== undefined) {
    for (const cid of new Set(p.credentialIds))
      if (!getRow(sqlite, 'credentials', cid)) objectNotFound('credential', cid)
    sets.push('credentialIds=?')
    vals.push(JSON.stringify([...new Set(p.credentialIds)]))
  }
  sets.push('updatedAt=?')
  vals.push(now(), p.id)
  sqlite.prepare(`UPDATE repos SET ${sets.join(',')} WHERE id=?`).run(...vals)
  return repoGet(ctx, { id: p.id })
}
const repoDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  const sqlite = db(ctx)
  if (!getRow(sqlite, 'repos', p.id)) objectNotFound('repo', p.id)
  const used = sqlite
    .prepare(
      `SELECT 1 FROM tasks WHERE repoId=? OR EXISTS(SELECT 1 FROM json_each(referencedRepoIds) WHERE value=?) UNION ALL SELECT 1 FROM collections WHERE EXISTS(SELECT 1 FROM json_each(repoIds) WHERE value=?) LIMIT 1`,
    )
    .get(p.id, p.id, p.id)
  if (used)
    throw new RpcError('ObjectInUse', 'Repo is in use', {
      objectType: 'repo',
      objectId: p.id,
    })
  sqlite.prepare('DELETE FROM repos WHERE id=?').run(p.id)
  return { deleted: true }
}

export function registerRepoRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'repo/create': repoCreate,
    'repo/list': repoList,
    'repo/get': repoGet,
    'repo/update': repoUpdate,
    'repo/delete': repoDelete,
  }))
    register(method, handler)
}
