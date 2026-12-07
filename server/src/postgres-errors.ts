import { RpcError } from './errors.js'

export function postgresSqlState(error: unknown): string {
  let current = error
  const seen = new Set<unknown>()
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current)
    if ('code' in current && typeof current.code === 'string') return current.code
    current = 'cause' in current ? current.cause : undefined
  }
  return ''
}

function errorField(error: unknown, key: string): string {
  let current = error
  const seen = new Set<unknown>()
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current)
    if (key in current) {
      const value = (current as Record<string, unknown>)[key]
      if (typeof value === 'string') return value
    }
    current = 'cause' in current ? current.cause : undefined
  }
  return ''
}

export function mapRepoNameConflict(error: unknown): Error {
  if (error instanceof RpcError) return error
  if (
    postgresSqlState(error) === '23505' &&
    errorField(error, 'constraint') === 'idx_repos_active_name'
  )
    return new RpcError('ObjectAlreadyExists', '该团队下已有同名代码库，请先改名')
  return mapPostgresError(error)
}

export function mapPostgresError(error: unknown): Error {
  if (error instanceof RpcError) return error
  switch (postgresSqlState(error)) {
    case '23505':
      return new RpcError('ObjectAlreadyExists', '对象已存在')
    case '23503':
      return new RpcError('ObjectNotFound', '关联的对象不存在')
    case '23502':
    case '23514':
      return new RpcError('InvalidParams', '数据约束校验失败')
    case '55P03':
      return new RpcError('ObjectInUse', '数据对象正在使用中')
    case '40P01':
      return new RpcError('ObjectInUse', '数据对象发生冲突，请重试')
    default:
      return isDatabaseUnavailable(error)
        ? new RpcError('DatabaseUnavailable', '数据库暂时不可用，请稍后重试')
        : error instanceof Error
          ? error
          : new Error(String(error))
  }
}

// 连接类失败：数据库进程没了、网络断了、连接被服务端掐断、连接池满、库还不存在。
// 这些不是业务错误，调用方重试就可能恢复，所以要能和 500 区分开。
const DATABASE_DOWN_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EPIPE',
  '57P01', // admin_shutdown
  '57P02',
  '57P03',
  '53300',
  '3D000',
  '28P01',
  '28000',
])

export function isDatabaseUnavailable(error: unknown): boolean {
  const code = postgresSqlState(error)
  if (DATABASE_DOWN_CODES.has(code)) return true
  // 08xxx 是 SQLSTATE 的 connection_exception 一族。
  if (code.startsWith('08')) return true
  return /Query read timeout|Connection terminated|timeout exceeded when trying to connect/i.test(
    errorMessage(error),
  )
}

function errorMessage(error: unknown): string {
  let current = error
  const seen = new Set<unknown>()
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current)
    if ('message' in current && typeof current.message === 'string') return current.message
    current = 'cause' in current ? current.cause : undefined
  }
  return ''
}
