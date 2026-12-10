/** 引擎/模型候选加载失败时的用户可见文案：电脑离线、引擎信息不可用与一般错误分开。 */
import { errorText, isSdkError } from '@/lib/sdk'

export function getRuntimeErrorMessage(cause: unknown): string {
  if (isSdkError(cause) && cause.code === 'ComputerOffline') return errorText(cause, '电脑离线')
  if (isSdkError(cause) && cause.code === 'RuntimeUnavailable') {
    return errorText(cause, '编程引擎信息当前不可用')
  }
  return errorText(cause)
}
