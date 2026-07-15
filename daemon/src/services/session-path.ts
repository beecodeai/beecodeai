/**
 * session-path — 会话 PATH 前置 WRAPPERS_DIR 与 BIN_DIR 的单一真相源
 *
 * daemon/bin（BIN_DIR）放置 beecodeai CLI 与 guard wrapper 报错 stub。
 * guard wrapper 渲染产物在 CACHE_DIR/wrappers/，由 daemon 启动时渲染。
 * 所有 runtime 启动 session 时把 WRAPPERS_DIR 和 BIN_DIR 前置到子进程 PATH：
 * - WRAPPERS_DIR 必须排在 BIN_DIR 前面，确保渲染后的 guard wrapper 优先命中，
 *   BIN_DIR 中的 fallback stub 仅为最后兜底。
 * - beecodeai CLI 在 BIN_DIR 中，经 BIN_DIR 命中。
 *
 * OpenCode/Mimo 无独立 session env，经 daemon 全局 process.env.PATH 继承（见 index.ts），
 * 不走本助手。
 */
import { BIN_DIR } from './exec-utils'
import { WRAPPERS_DIR } from './real-bin'
import { taskRoot } from './task-paths'

/**
 * 把 WRAPPERS_DIR 和 BIN_DIR 前置到 PATH，WRAPPERS_DIR 优先。
 *
 * @param basePath - 基础 PATH，缺省用 process.env.PATH
 * @returns `${WRAPPERS_DIR}:${BIN_DIR}:${basePath}`；basePath 为空时不产生尾随冒号
 */
export function prependBinDir(basePath?: string): string {
  const base = basePath ?? process.env.PATH ?? ''
  const prefix = `${WRAPPERS_DIR}:${BIN_DIR}`
  return base ? `${prefix}:${base}` : prefix
}

/**
 * 构建 agent 子进程统一的 beecodeai 上下文环境变量。
 *
 * 所有 runtime 在启动 agent 子进程时调用此函数，确保：
 * - agent 内部的 beecodeai CLI 知道调用者身份（AGENT_ID/TASK_ID）
 * - agent CLI 能连到正确的 daemon 端口（BEECODEAI_PORT）
 * - 多实例 daemon 场景下 agent 不会连错端口
 *
 * BEECODEAI_PORT 取值：process.env.BEECODEAI_PORT ?? process.env.PORT
 * systemd unit Environment 和 CLI --port 两种启动方式都会设置 process.env.PORT。
 *
 * @returns 部分 env 对象（不含 PATH），调用方需自行合并到子进程 env 中
 */
export function buildBeecodeaiContextEnv(opts: {
  agentId?: string
  taskId?: string
}): Record<string, string> {
  const port = process.env.BEECODEAI_PORT ?? process.env.PORT
  const env: Record<string, string> = {}
  if (port) env.BEECODEAI_PORT = port
  if (opts.agentId) env.BEECODEAI_AGENT_ID = opts.agentId
  if (opts.taskId) {
    env.BEECODEAI_TASK_ID = opts.taskId
    env.BEECODEAI_TASK_DIR = taskRoot(opts.taskId)
  }
  return env
}
