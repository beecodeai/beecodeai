import { isSdkError } from '@/lib/sdk/errors'

/**
 * 记忆 / 记忆池用户可见错误：按稳定 code 映射中文，未知错误给通用文案并保留诊断。
 * 已知的 ObjectModified / ObjectAlreadyExists 交由调用方渲染服务端的具体指引。
 */
export function memoryErrorMessage(error: unknown, fallback: string): string {
  if (isSdkError(error)) {
    if (error.code === 'PermissionDenied') return '你没有权限操作该记忆或记忆池'
    if (error.code === 'ObjectNotFound') return '记忆或记忆池不存在'
  }
  console.error(error)
  return fallback
}
