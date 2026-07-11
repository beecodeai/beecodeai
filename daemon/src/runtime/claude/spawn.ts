/**
 * claude-spawn — Claude SDK spawnClaudeCodeProcess 回调构造
 *
 * Claude SDK 提供 spawnClaudeCodeProcess 官方钩子拦截 CLI 进程启动。
 * 我们在回调内自己 spawn 拿到 pid，再把根进程挂入 session cgroup：
 * CLI 根进程进 cgroup 后，其 spawn 的 bash/grep/python 等子进程自动继承。
 *
 * 注意：一旦提供自定义 spawn，SDK 不再走内置 spawnLocalProcess()，
 * 因此 options.stderr 转发不会被调用，必须在此手动复刻 stderr 转发
 * 及 stdio/env/signal/windowsHide 等默认行为（对齐 SDK 0.3.201）。
 */

import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import type { RuntimeResourceScope } from '../../resources/interface'

/** attachPid 失败 fail-closed 时，SIGTERM 到 SIGKILL 的宽限窗口 (ms) */
const GRACEFUL_KILL_MS = 2_000

/** buildClaudeSpawn 参数 */
export interface ClaudeSpawnInit {
  /** session 资源管控 scope（框架注入） */
  resourceScope: RuntimeResourceScope
  /** stderr 行转发回调（复用 agent-options 的 [sdk:stderr] 格式） */
  stderr: (data: string) => void
  /** 日志用 session 标签 */
  sessionLabel: string
  /** spawn 实现注入（测试用，默认 node child_process.spawn） */
  spawnImpl?: typeof nodeSpawn
}

/**
 * 构造 Claude SDK 的 spawnClaudeCodeProcess 回调。
 *
 * 回调内：
 * 1. 用注入的 spawn 复刻 SDK 默认 spawnLocalProcess 行为
 * 2. 手动转发 child.stderr（自定义 spawn 后 SDK 不再调 options.stderr）
 * 3. 拿到 child.pid → attachPid(pid)（fire-and-forget，几毫秒窗口是已接受取舍）
 * 4. attachPid reject → fail-closed：log + best-effort SIGTERM→SIGKILL
 *    （attach 失败时进程不在 cgroup 内，scope.kill 杀不到，只能 child.kill）
 */
export function buildClaudeSpawn(init: ClaudeSpawnInit): (options: SpawnOptions) => SpawnedProcess {
  const { resourceScope, stderr, sessionLabel } = init
  const spawn = init.spawnImpl ?? nodeSpawn

  return (options: SpawnOptions): SpawnedProcess => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    // 手动转发 stderr（自定义 spawn 后 SDK 内置转发失效）
    child.stderr?.on('data', (data: Buffer) => stderr(data.toString()))

    // 把 CLI 根进程挂入 session cgroup
    if (child.pid !== undefined) {
      void resourceScope.attachPid(child.pid).catch((err: unknown) => {
        // Noop scope 的 attachPid 恒 resolve，reject 只可能来自 cgroup 模式
        // → 期望隔离但根进程没挂进去 = 真的漏管，fail-closed 杀掉
        console.error(
          `[sdk:attachPid session=${sessionLabel}] attach failed, killing child: ${String(err)}`,
        )
        failClosedKill(child)
      })
    }

    return child as SpawnedProcess
  }
}

/** best-effort 终止 child：SIGTERM，宽限窗口后仍存活则 SIGKILL */
function failClosedKill(child: ChildProcess): void {
  child.kill('SIGTERM')
  setTimeout(() => {
    // Node 语义：child.killed 只表示信号已发送，不代表进程已退出。
    // 用 exitCode/signalCode 判断是否仍存活：两者皆 null = 进程还活着。
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
  }, GRACEFUL_KILL_MS).unref?.()
}
