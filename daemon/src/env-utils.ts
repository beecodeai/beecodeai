/**
 * Env 合并 — 把 process.env 作为基础，叠加调用方传入的 env。
 *
 * 用途：SDK Options.env 一旦设置就完全替代 process.env（SDK 内部 spawn 行为），
 * 这里保证 PATH/HOME 等系统变量在用户提供 env 时仍然被保留。
 */

export function mergeEnv(incomingEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  return { ...env, ...(incomingEnv ?? {}) }
}
