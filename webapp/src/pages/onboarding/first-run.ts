/**
 * 首跑判据：账号还没有任何任务、也没有任何智能体时才显示 onboarding。
 *
 * 为什么两个条件都要：
 * - 只看「没有智能体」：删掉最后一个助手的老用户会被拉回首跑。
 * - 只看「没有任务」：任务删掉也会回来，同样误伤。
 *
 * 为什么要求 loaded：加载中不能当成「什么都没有」，否则每次进首页都会闪一下 onboarding。
 */
export interface FirstRunInput {
  /** 智能体列表是否已加载完成 */
  agentsLoaded: boolean
  /** 代码库列表是否已加载完成（预建的「临时目录」要就位） */
  reposLoaded: boolean
  /** 电脑列表是否已加载完成 */
  computersLoaded: boolean
  /** 任务列表是否仍在加载 */
  tasksLoading: boolean
  agentCount: number
  /** 进行中 + 待办 + 置顶等未关闭任务数 */
  openTaskCount: number
  /** 已关闭任务总数 */
  closedTaskCount: number
  /** 已关闭任务摘要是否已加载（未加载时不能断言「没有任务」） */
  closedLoaded: boolean
}

export function shouldShowOnboarding(input: FirstRunInput): boolean {
  if (!input.agentsLoaded || !input.reposLoaded || !input.computersLoaded) return false
  if (input.tasksLoading) return false
  // 已关闭任务只在展开时加载：没加载过就不能断言「一个任务都没有」
  if (!input.closedLoaded) return false
  if (input.agentCount > 0) return false
  return input.openTaskCount + input.closedTaskCount === 0
}
