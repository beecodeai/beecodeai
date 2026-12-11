import { create } from 'zustand'
import type { ServerHealth } from '@/lib/sdk/modules/server'
import { applyServerHealth } from '@/services/server-features-store'

/** 轮询间隔：> 单次请求超时（10 秒），保证单飞不重叠。 */
export const SERVER_HEALTH_POLL_MS = 15_000
/** 连续失败这么多次才判故障：一次弱网抖动不代表服务挂了。 */
const FAILURE_THRESHOLD = 2

interface ServerHealthStore {
  /** 最近一次成功的 health；失败不清空，界面保持上一次结论。 */
  health: ServerHealth | null
  /** 连续失败次数。 */
  failures: number
  /** 连不上的判定：连续 2 次失败/超时。 */
  failing: boolean
  applyHealth(health: ServerHealth): void
  noteFailure(): void
  reset(): void
}

/**
 * 全局唯一的服务端健康轮询结果（SSOT）。
 *
 * 只做界面展示：首屏告警、本机页、启动分流都读它；它不触发任何原生启动动作
 * （接入器的启动由监护人进程按期望状态拉起，见 RuntimeController）。
 */
export const useServerHealthStore = create<ServerHealthStore>()((set) => ({
  health: null,
  failures: 0,
  failing: false,
  applyHealth: (health) => set({ health, failures: 0, failing: false }),
  noteFailure: () =>
    set((state) => {
      const failures = state.failures + 1
      return { failures, failing: failures >= FAILURE_THRESHOLD }
    }),
  reset: () => set({ health: null, failures: 0, failing: false }),
}))

let timer: ReturnType<typeof setInterval> | null = null
let inFlight = false
let current: (() => Promise<ServerHealth>) | null = null

async function pollOnce(): Promise<void> {
  if (inFlight || !current) return
  inFlight = true
  try {
    const health = await current()
    useServerHealthStore.getState().applyHealth(health)
    // 部署能力开关跟着同一次探测更新：读不到时 applyServerHealth 不写（保持原值）。
    applyServerHealth(health)
  } catch {
    // 失败的细节由调用方（错误页 / 本机页）按 health 缺失体现，这里只记次数。
    useServerHealthStore.getState().noteFailure()
  } finally {
    inFlight = false
  }
}

/** 启动唯一轮询。重复调用复用同一个循环；换服务器时先 stop 再 start。 */
export function startServerHealthPolling(fetchHealth: () => Promise<ServerHealth>): void {
  current = fetchHealth
  if (timer) return
  void pollOnce()
  timer = setInterval(() => void pollOnce(), SERVER_HEALTH_POLL_MS)
}

/**
 * 立刻补探一次健康结论。
 *
 * 轮询是 15 秒一次，而本机页的动作（停止/启动/重启单个组件）只重读原生状态：不补这一次，
 * 动作完成后这一行会继续按动作前的结论渲染十几秒，看起来像「重启没生效」。
 * 与轮询共用单飞标记；没有在轮询时（例如还没登录）什么都不做。
 */
export function refreshServerHealth(): Promise<void> {
  return pollOnce()
}

export function stopServerHealthPolling(): void {
  if (timer) clearInterval(timer)
  timer = null
  current = null
  inFlight = false
}
