/**
 * Task Handlers — barrel 模块
 *
 * 所有外部导入路径不变。实际逻辑拆分到：
 * - task-crud.ts       — list / get / getEvents / create / update
 * - task-lifecycle.ts  — close / reopen / updateStage / link
 * - task-agents.ts     — updateAgents
 * - task-recurring.ts  — recurring 相关 + trigger
 * - task-copy.ts       — copy
 */

export { handleTaskUpdateAgents } from './task-agents'
export { handleTaskUpdateAutoFollowUp } from './task-auto-follow-up'
export { handleTaskCopy } from './task-copy'
export {
  handleTaskCreate,
  handleTaskGet,
  handleTaskGetEvents,
  handleTaskList,
  handleTaskUpdate,
} from './task-crud'
export {
  handleTaskClose,
  handleTaskLink,
  handleTaskReopen,
  handleTaskUpdateStage,
} from './task-lifecycle'
export { closeAndChainRecurringTask, handleTaskTrigger } from './task-recurring'
