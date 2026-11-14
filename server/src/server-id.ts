/**
 * 部署身份：安装脚本/APP 生成并注入的只读 env。
 *
 * Server 不生成、不落库、不改写 env——DB 里再存一份只会在重装（env 重新生成）时产生两个身份。
 */
export function readServerId(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.BEECODEAI_SERVER_ID?.trim()
  if (!value || value.length > 64) return null
  return value
}
