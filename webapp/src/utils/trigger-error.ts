/**
 * trigger-error — 重复任务触发错误消息映射
 */

import { isSdkError } from '@/lib/sdk/errors.js'

/** 将 trigger API 错误转为用户友好的中文提示 */
export function getTriggerErrorMessage(error: unknown): string {
  if (isSdkError(error)) {
    switch (error.code) {
      case 'ObjectNotFound':
        return '任务不存在'
      case 'RunAlreadyActive':
        return '任务仍在执行中，本次未触发'
      case 'InvalidParams':
        return error.message
      default:
        return error.message
    }
  }
  return error instanceof Error ? error.message : '触发失败'
}
