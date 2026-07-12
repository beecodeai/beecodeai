/**
 * Runtime Env — 统一的 runtime 子进程环境变量构建
 *
 * 所有 runtime 在启动 agent 子进程时使用此函数构建环境变量，
 * 确保：
 * - 排除外层 agent 的身份环境变量（避免身份串扰）
 * - 注入正确的 agent/task 身份信息
 * - 保留 PATH/HOME 等系统变量
 */

import { buildBeecodeaiContextEnv, prependBinDir } from './session-path'

// 需要排除的环境变量（避免外层 agent 身份串扰到 runtime 子进程）
const EXCLUDED_ENV_KEYS = new Set(['BEECODEAI_AGENT_ID', 'BEECODEAI_TASK_ID'])

/**
 * 构建 runtime 子进程的环境变量
 *
 * @param opts.agentId - 当前 session 的 agent ID
 * @param opts.taskId - 当前 session 的 task ID
 * @param opts.extra - 额外的环境变量（如 provider 配置）
 * @returns 清理后的环境变量对象
 */
export function buildRuntimeEnv(opts: {
  agentId?: string
  taskId?: string
  extra?: Record<string, string>
}): Record<string, string> {
  // 1. 从 process.env 构造基础环境，排除身份变量
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !EXCLUDED_ENV_KEYS.has(key)) {
      env[key] = value
    }
  }

  // 2. 注入额外的环境变量（如 provider 配置）
  if (opts.extra) {
    Object.assign(env, opts.extra)
  }

  // 3. 最后注入正确的身份信息（确保不被 extra 覆盖）
  const ctxEnv = buildBeecodeaiContextEnv({ agentId: opts.agentId, taskId: opts.taskId })
  Object.assign(env, ctxEnv)

  // 4. 确保 PATH 包含 beecodeai 的 bin 目录
  env.PATH = prependBinDir(env.PATH)

  return env
}
