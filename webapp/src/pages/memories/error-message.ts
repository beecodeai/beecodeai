import { errorText, isSdkError } from '@/lib/sdk'

/** 记忆用户可见错误：按稳定 code 映射中文，未知错误给通用文案并保留诊断。 */
export function memoryErrorMessage(error: unknown): string {
  if (isSdkError(error)) {
    if (error.code === 'MEMORY_NOT_DELETABLE') return errorText(error, '遗忘记录不能删除')
    if (error.code === 'PermissionDenied') return errorText(error, '你没有权限删除这条记忆')
    if (error.code === 'ObjectNotFound') return errorText(error, '记忆不存在或已删除')
  }
  return errorText(error)
}
