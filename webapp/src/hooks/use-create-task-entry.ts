/**
 * 创建任务入口：可用性与位置。
 *
 * 标题栏 + 与手机 Tab 栏 + 共用这一处判据，避免两处各写一份条件后漂移。
 * 位置只看「Tab 栏是否真的会渲染」，不看视口宽度：
 * - Tab 栏的渲染条件是 `!isTauri() && isHomePage && !hostFirstRun` 且 `lg:hidden`；
 * - 桌面壳（Tauri）永不渲染 Tab 栏，所以桌面壳里任何宽度都用标题栏 +，
 *   包括工作区装不下 1024 时的窄窗口（见 daemon/desktop/src-tauri/src/gui/mod.rs 的最小宽度）。
 */
import { useMediaQuery } from '@/hooks/use-media-query'
import { isRepoSelectable } from '@/lib/repo-source'
import { useAgentStore } from '@/services/agent-store'
import { useRepoStore } from '@/services/repo-store'
import { isTauri } from '@/utils/platform'

export interface CreateTaskEntry {
  /** 有可用代码库且有可用智能体。数据未就绪时两者为空，返回 false，入口不闪。 */
  canCreate: boolean
  /** 入口放在 Tab 栏中间（仅浏览器里 Tab 栏会渲染时成立）。 */
  tabBarEntry: boolean
}

export function useCreateTaskEntry(): CreateTaskEntry {
  const repos = useRepoStore((state) => state.repos)
  const agents = useAgentStore((state) => state.agents)
  // 与 Tab 栏的 `lg:hidden` 同一个断点。不要用 useIsDesktop：那是 768，
  // 768–1023 会出现「Tab 栏 + 标题栏」双入口。
  const wide = useMediaQuery('(min-width: 1024px)')
  const canCreate = repos.some((repo) => isRepoSelectable(repo)) && agents.length > 0
  return { canCreate, tabBarEntry: !isTauri() && !wide }
}
