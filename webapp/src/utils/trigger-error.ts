/**
 * trigger-error — 重复任务触发错误消息映射
 */

import { isSdkError } from '@/lib/sdk/errors.js'

/** 将 trigger API 错误转为用户友好的中文提示 */
export function getTriggerErrorMessage(error: unknown): string {
  if (isSdkError(error)) {
    switch (error.code) {
      case 'TaskNotFound':
        return '任务不存在'
      case 'InvalidParams':
        if (error.message.includes('不是重复任务')) return '这不是重复任务'
        if (error.message.includes('已关闭')) return '任务已关闭'
        if (error.message.includes('未配置 agent')) return '未配置默认 Agent，请编辑任务'
        return error.message
      default:
        return error.message
    }
  }
  return error instanceof Error ? error.message : '触发失败'
}
