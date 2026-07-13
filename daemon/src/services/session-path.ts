/**
 * session-path — 会话 PATH 前置 BIN_DIR 的单一真相源
 *
 * daemon/bin（BIN_DIR）放置 beecodeai CLI 与 guard wrapper 报错 stub。
 * guard wrapper 渲染产物在 CACHE_DIR/wrappers/，由 daemon 启动时渲染。
 * 所有 runtime 启动 session 时把 BIN_DIR 前置到子进程 PATH，让 agent shell 能调
 * beecodeai；git/gh/glab/mcporter 经 WRAPPERS_DIR 命中 guard wrapper（由
 * server.ts 注入 process.env.PATH）。
 *
 * OpenCode/Mimo 无独立 session env，经 daemon 全局 process.env.PATH 继承（见 index.ts），
 * 不走本助手。
 */
import { BIN_DIR } from './exec-utils'
import { taskRoot } from './task-paths'

/**
 * 把 BIN_DIR 前置到 PATH。
 *
 * @param basePath - 基础 PATH，缺省用 process.env.PATH
 * @returns `${BIN_DIR}:${basePath}`；basePath 为空时仅返回 BIN_DIR（不产生尾随冒号）
 */
export function prependBinDir(basePath?: string): string {
  const base = basePath ?? process.env.PATH ?? ''
  return base ? `${BIN_DIR}:${base}` : BIN_DIR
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
