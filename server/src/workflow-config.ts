/**
 * 任务卡（Task Card）机制的服务端配置。
 */

/** 轻回复正文上限（UTF-8 字节）；普通 reaction 和 accept 的短正文共用。 */
export const LIGHT_REPLY_MAX_BYTES = 8

/** 卡正文 token 上限（约一屏，复用 token-estimator 的估算）。可用环境变量覆盖。 */
export function cardMaxTokens(): number {
  const raw = process.env.BEECODEAI_SERVER_CARD_MAX_TOKENS
  if (raw === undefined) return 400
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 400
}
