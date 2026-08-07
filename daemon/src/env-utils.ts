/**
 * Env 合并 — 把 process.env 作为基础，叠加调用方传入的 env。
 *
 * 用途：SDK Options.env 一旦设置就完全替代 process.env（SDK 内部 spawn 行为），
 * 这里保证 PATH/HOME 等系统变量在用户提供 env 时仍然被保留。
 *
 * 注意：自动排除 BEECODEAI_AGENT_ID 和 BEECODEAI_TASK_ID，避免身份串扰。
 * Runtime Worker 的 session environment finalizer 负责注入当前身份。
 */

// 需要排除的环境变量（避免外层 agent 身份串扰到 runtime 子进程）
const EXCLUDED_ENV_KEYS = new Set(['BEECODEAI_AGENT_ID', 'BEECODEAI_TASK_ID'])

export function mergeEnv(incomingEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !EXCLUDED_ENV_KEYS.has(key)) env[key] = value
  }
  return { ...env, ...(incomingEnv ?? {}) }
}
