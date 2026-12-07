import { type ServerHealth, serverHealthState } from '@/lib/sdk/modules/server'

/**
 * health 的界面文案。只回答用户此刻要判断的事：现在能不能用、卡在哪一步、要不要重试。
 * 与 `server/src/health.ts` 的 6 个状态一一对应，不另造状态。
 */
export function serverHealthMessage(health: ServerHealth): string {
  switch (serverHealthState(health)) {
    case 'database_unavailable':
      // 「5 秒无响应」和「连不上」是两种故障：前者在等服务端，后者根本没有数据库进程可连。
      return health.error === 'timeout' ? '数据库 5 秒无响应' : '数据库连不上'
    case 'database_initializing':
      return '数据库初始化中'
    case 'database_failed':
      return '数据库初始化失败'
    case 'initializing':
      return '服务初始化中'
    case 'initialization_failed':
      // 已有管理员时仍然可以登录：不要用一句「初始化失败」把人挡在门外。
      return health.initialized === true ? '服务初始化失败，可先登录' : '服务初始化失败'
    case 'ready':
      return health.initialized === null ? '登录状态未知，稍后重试' : '服务正常'
  }
}

export interface ServiceRowView {
  tone: 'ok' | 'warn' | 'bad'
  label: string
}

/**
 * 本机页「数据库」行：进程级事实优先于服务端自述。
 *
 * 为什么：Server 还没感知到数据库已经退出时，health 仍可能报 connected；
 * 而数据库进程已经退出时，App 侧的 watcher 是唯一不依赖 Server 的证据。
 */
export function databaseRowView(input: {
  health: ServerHealth | null | undefined
  processState?: 'up' | 'down' | 'unknown'
  exitCode?: number | null
}): ServiceRowView {
  if (input.processState === 'down')
    return {
      tone: 'bad',
      label: input.exitCode ? `进程已退出（${input.exitCode}）` : '进程已退出',
    }
  const health = input.health
  if (!health) return { tone: 'warn', label: input.processState === 'up' ? '状态读取中' : '未知' }
  switch (serverHealthState(health)) {
    case 'database_unavailable':
      return { tone: 'bad', label: health.error === 'timeout' ? '5 秒无响应' : '连不上' }
    case 'database_initializing':
      return { tone: 'warn', label: '初始化中' }
    case 'database_failed':
      return { tone: 'bad', label: '初始化失败' }
    // 库已经连上、迁移也过了：初始化那一步失败不影响数据库本身。
    default:
      return { tone: 'ok', label: '正常' }
  }
}
