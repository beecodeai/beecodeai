import { z } from 'zod'
import {
  assertComputer,
  sql as db,
  getRow,
  uuid as id,
  stamp as now,
  parse,
  type Register,
  strict,
} from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
function installCommand(publicUrl: string, computerId: string): string {
  return `curl -fsSL ${shellQuote(`${publicUrl}/install-daemon.sh`)} | sh -s -- --server-url ${shellQuote(publicUrl)} --computer-id ${shellQuote(computerId)}`
}
const computerCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ displayName: z.string().trim().min(1) }), raw)
  const computerId = id('computer')
  const time = now()
  db(ctx)
    .prepare(
      'INSERT INTO computers(id,displayName,daemonEndpoint,deletedAt,createdAt,updatedAt) VALUES(?,?,NULL,NULL,?,?)',
    )
    .run(computerId, p.displayName, time, time)
  return {
    computerId: computerId,
    installCommand: installCommand(ctx.deps.publicUrl, computerId),
  }
}
const computerList: RpcHandler = async (ctx, raw) => {
  parse(strict({ includeDeleted: z.boolean().optional() }), raw)
  const include = (raw as { includeDeleted?: boolean }).includeDeleted
  return {
    items: db(ctx)
      .prepare(
        `SELECT * FROM computers ${include ? '' : 'WHERE deletedAt IS NULL'} ORDER BY createdAt,id`,
      )
      .all(),
  }
}
const computerGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().min(1) }), raw)
  const row = getRow(db(ctx), 'computers', p.id)
  if (!row) throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
  return row
}
const computerRename: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().min(1), displayName: z.string().trim().min(1) }), raw)
  const result = db(ctx)
    .prepare('UPDATE computers SET displayName=?,updatedAt=? WHERE id=?')
    .run(p.displayName, now(), p.id)
  if (!result.changes)
    throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
  return getRow(db(ctx), 'computers', p.id)
}
const computerInstall: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().min(1) }), raw)
  assertComputer(db(ctx), p.id)
  return { computerId: p.id, installCommand: installCommand(ctx.deps.publicUrl, p.id) }
}

function candidateEndpoint(value: string): string {
  let u: URL
  try {
    u = new URL(value)
  } catch {
    throw new RpcError('InvalidParams', 'Invalid advertise endpoint')
  }
  if (
    !['http:', 'https:'].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (u.pathname && u.pathname !== '/')
  )
    throw new RpcError('InvalidParams', 'Invalid advertise endpoint')
  u.pathname = ''
  return u.toString().replace(/\/$/, '')
}
const computerRegister: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      computerId: z.string(),
      listenPort: z.number().int().min(1).max(65535),
      advertise_endpoint: z.string().optional(),
    }),
    raw,
  )
  const computer = getRow(db(ctx), 'computers', p.computerId)
  if (!computer)
    throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.computerId })
  if (computer.deletedAt !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computerId: p.computerId })
  const peer = (ctx.peerIp ?? '').replace(/^::ffff:/, '')
  const peerUrl = peer.includes(':')
    ? `http://[${peer}]:${p.listenPort}`
    : `http://${peer}:${p.listenPort}`
  const candidates = [
    ...(p.advertise_endpoint ? [candidateEndpoint(p.advertise_endpoint)] : []),
    peerUrl,
  ]
  let endpoint: string | undefined
  for (const c of new Set(candidates)) {
    try {
      const health = await ctx.deps.daemonClient.health(c, p.computerId, ctx.requestId)
      if (health.computerId === p.computerId) {
        endpoint = c
        break
      }
    } catch {}
  }
  if (!endpoint) throw new RpcError('EndpointUnreachable', 'Daemon endpoint is unreachable')
  db(ctx).transaction(() =>
    db(ctx)
      .prepare('UPDATE computers SET daemonEndpoint=?,updatedAt=? WHERE id=? AND deletedAt IS NULL')
      .run(endpoint, now(), p.computerId),
  )()
  queueMicrotask(() => ctx.deps.coordinator.enqueueComputer(p.computerId))
  return { computerId: p.computerId, daemonEndpoint: endpoint }
}
const computerDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  const sqlite = db(ctx)
  let endpoint: string | null = null
  const ids: string[] = []
  sqlite.transaction(() => {
    const c = getRow(sqlite, 'computers', p.id)
    if (!c) throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
    if (c.deletedAt !== null) return
    endpoint = c.daemonEndpoint as string | null
    const at = now()
    for (const r of sqlite
      .prepare("SELECT id FROM sessions WHERE computerId=? AND desiredState='active'")
      .all(p.id) as { id: string }[]) {
      sqlite
        .prepare(
          "UPDATE sessions SET desiredState='ended',desiredReason='computer_deleted',desiredEndedAt=?,updatedAt=? WHERE id=?",
        )
        .run(at, at, r.id)
      ids.push(r.id)
    }
    sqlite.prepare('UPDATE computers SET deletedAt=?,updatedAt=? WHERE id=?').run(at, at, p.id)
  })()
  for (const sid of ids) ctx.deps.coordinator.enqueueSession(sid, endpoint ?? undefined)
  return { deleted: true }
}

export function registerComputerRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'computer/create': computerCreate,
    'computer/list': computerList,
    'computer/get': computerGet,
    'computer/rename': computerRename,
    'computer/installCommand': computerInstall,
    'daemon/computer/register': computerRegister,
    'computer/delete': computerDelete,
  }))
    register(method, handler)
}
