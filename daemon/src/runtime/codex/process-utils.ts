/**
 * Codex 进程树工具函数
 *
 * Codex CLI 有 Node.js wrapper (MainThread) → Rust real binary 两层架构。
 * `codex-app-server-client` 的 `client.process.pid` 返回的是 wrapper 的 PID，
 * 真正的 app-server 是 wrapper fork 出的 Rust binary。
 *
 * cgroup v2 进程迁移只对 fork 后的子进程生效（子进程 fork 时继承父进程的
 * 当前 cgroup）。wrapper 在 createClient() 返回前已 fork binary，binary
 * 在 daemon cgroup 且不会随 wrapper 迁移。必须单独 attach。
 */

import { readdirSync, readFileSync } from 'node:fs'

/**
 * 获取指定 PID 的直接子进程 PID 列表（扫描所有线程，去重）。
 *
 * 遍历 /proc/<pid>/task/* /children，每个线程的 children 文件列出
 * 该线程 fork 的子进程 PID（内核维护，无 procfs 竞态）。
 *
 * 必须遍历所有线程：Node.js worker thread 内 fork 子进程时，子 PID
 * 只出现在 worker tid 的 children 中，主线程的 children 为空。
 *
 * @param pid - 父进程 PID
 * @returns 去重后的子进程 PID 数组（无子进程时返回空数组）
 */
export function getChildPids(pid: number): number[] {
  const seen = new Set<number>()
  try {
    const taskDir = '/proc/' + pid + '/task'
    const threads = readdirSync(taskDir)
    for (const tid of threads) {
      try {
        const content = readFileSync(taskDir + '/' + tid + '/children', 'utf-8')
        for (const token of content.trim().split(/\s+/)) {
          if (!token) continue
          const childPid = Number(token)
          // 过滤非有限正整数（NaN / Infinity / 0 / 负数）
          if (Number.isFinite(childPid) && childPid > 0) {
            seen.add(childPid)
          }
        }
      } catch {
        // 该线程无子进程或已退出 → skip
      }
    }
  } catch {
    // /proc/<pid>/task 不存在 → 进程已退出
  }
  return [...seen]
}
