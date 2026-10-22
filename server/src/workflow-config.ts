/**
 * 任务卡（Task Card）机制的服务端配置。
 *
 * @human 门禁默认关闭：本 PR 先上能力（服务端支持 + UI 渲染），
 * 待提示词改动（任务 44244）合并后再由配置打开。
 */
export function humanMentionGateEnabled(): boolean {
  const raw = process.env.BEECODEAI_SERVER_HUMAN_MENTION_GATE?.trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

/** 卡正文 token 上限（约一屏，复用 token-estimator 的估算）。可用环境变量覆盖。 */
export function cardMaxTokens(): number {
  const raw = process.env.BEECODEAI_SERVER_CARD_MAX_TOKENS
  if (raw === undefined) return 400
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 400
}
