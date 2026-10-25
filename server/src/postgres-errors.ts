import { RpcError } from './errors.js'

function sqlState(error: unknown): string {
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
  if (sqlState(error) === '23505' && errorField(error, 'constraint') === 'idx_repos_active_name')
    return new RpcError('ObjectAlreadyExists', '该团队下已有同名代码库，请先改名')
  return mapPostgresError(error)
}

export function mapPostgresError(error: unknown): Error {
  if (error instanceof RpcError) return error
  switch (sqlState(error)) {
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
      return error instanceof Error ? error : new Error(String(error))
  }
}
