/**
 * 任务卡（Task Card）机制的服务端配置。
 */

/** 轻回复正文上限（UTF-8 字节）；普通 reaction 和 accept 的短正文共用。 */
export const LIGHT_REPLY_MAX_BYTES = 8

/** 呈报评论正文 token 上限（约一屏，按 token-estimator 估算）。 */
export const CARD_MAX_TOKENS = 400
