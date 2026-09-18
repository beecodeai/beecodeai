/** Workflow 动作/阶段的中文标签，取值与 webapp/src/lib/task-workflow.ts 一致（由 workflow-labels.test.ts 断言）。 */
export const WORKFLOW_ACTION_LABELS: Readonly<Record<string, string>> = {
  'approve-proposal': '批准实施',
  'request-review': '提交成果',
  'request-changes': '要求修改',
  'approve-for-acceptance': '提交验收',
  reject: '退回实施',
  accept: '验收完成',
  rediscuss: '回到讨论',
  end: '结束任务',
  'enter-privileged': '开启特权',
  'exit-privileged': '关闭特权',
}

export const WORKFLOW_STAGE_LABELS: Readonly<Record<string, string>> = {
  discussing: '讨论',
  developing: '实施',
  reviewing: '审查',
  acceptance: '验收',
  done: '完成',
}

/** 未知动作原样返回，避免系统事件 content 里出现 undefined。 */
export function workflowActionLabel(action: string): string {
  return WORKFLOW_ACTION_LABELS[action] ?? action
}

/** 未知阶段原样返回，避免系统事件 content 里出现 undefined。 */
export function workflowStageLabel(stage: string): string {
  return WORKFLOW_STAGE_LABELS[stage] ?? stage
}
