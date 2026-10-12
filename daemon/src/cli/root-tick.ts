/**
 * root-tick — 以 root 回收 daemon 删除不掉的任务目录（root 属主残留）。
 *
 * 由 host（root）每次 run 以 30s 硬超时调用。单真源是
 * `<dataRoot>/task-cleanup/<taskId>` 标记文件：按文件 mtime（最后一次尝试）升序轮转，
 * 处理前先把 mtime 更新为 now（移到队尾）；**只删目录/入口、不删标记**——标记是 daemon
 * 的对账凭据，下一轮 sweep 见目录已不存在会清标记并计 `cleaned+1`。删除复用唯一实现
 * `cleanupTaskStorage`。
 */
import { resolve } from 'node:path'
import { listTaskCleanups, markTaskCleanupAttempted } from '../services/task-cleanup-queue'

export interface RootTickDependencies {
  /** 进程是否 root；测试注入用。 */
  getEuid?: () => number
  /** 设置本部署数据目录；测试注入用，默认写 process.env.BEECODEAI_DIR。 */
  setDataRoot?: (dataRoot: string) => void
  /** 删除实现；默认唯一实现 cleanupTaskStorage。 */
  cleanupTask?: (taskId: number) => Promise<unknown>
  now?: () => number
  logger?: (event: Record<string, unknown>) => void
}

export interface RootTickReport {
  dataRoot: string
  scanned: number
  cleaned: number
  failed: number
}

function currentEuid(): number {
  if (typeof process.geteuid !== 'function') {
    throw new Error('daemon root-tick must run as root (geteuid unavailable)')
  }
  return process.geteuid()
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

export async function runRootTick(
  dataRoot: string,
  dependencies: RootTickDependencies = {},
): Promise<RootTickReport> {
  const getEuid = dependencies.getEuid ?? currentEuid
  if (getEuid() !== 0) throw new Error('daemon root-tick must run as root')
  const now = dependencies.now ?? Date.now
  // 懒加载：避免每个 daemon CLI 命令都拉入 task-cleanup/task-subvolume/btrfs-command。
  const cleanupTask =
    dependencies.cleanupTask ?? (await import('../services/task-cleanup')).cleanupTaskStorage
  const log =
    dependencies.logger ??
    ((event: Record<string, unknown>) => {
      const line = JSON.stringify(event)
      if (event.level === 'warn' || event.level === 'error') console.error(line)
      else console.log(line)
    })

  const resolved = resolve(dataRoot)
  // cleanupTaskStorage 通过 getBeecodeaiDir() 解析任务路径；root-tick 用它锚定到本部署。
  if (dependencies.setDataRoot) dependencies.setDataRoot(resolved)
  else process.env.BEECODEAI_DIR = resolved

  const markers = (await listTaskCleanups(resolved)).sort((a, b) => a.attemptedAt - b.attemptedAt)
  const report: RootTickReport = {
    dataRoot: resolved,
    scanned: markers.length,
    cleaned: 0,
    failed: 0,
  }
  for (const marker of markers) {
    try {
      // 先轮转：失败或被杀后该任务已排到队尾，未处理的项更旧、下轮优先。
      await markTaskCleanupAttempted(resolved, marker.taskId, now())
    } catch (error) {
      if (isEnoent(error)) continue
      throw error
    }
    try {
      const result = (await cleanupTask(marker.taskId)) as { status?: string } | undefined
      // 删除成功但**不删标记**：标记是 daemon 的对账凭据。下一轮 sweep 看到目录已不存在，
      // 会清标记并计 cleaned+1；root-tick 只负责以 root 删目录/入口。
      if (result?.status === 'cleaned') {
        report.cleaned += 1
        log({
          level: 'info',
          component: 'daemon-root-tick',
          phase: 'task',
          taskId: marker.taskId,
          outcome: 'cleaned',
        })
      }
    } catch (error) {
      report.failed += 1
      log({
        level: 'warn',
        component: 'daemon-root-tick',
        phase: 'task',
        taskId: marker.taskId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  log({
    level: 'info',
    component: 'daemon-root-tick',
    phase: 'tick',
    scanned: report.scanned,
    cleaned: report.cleaned,
    failed: report.failed,
  })
  return report
}
