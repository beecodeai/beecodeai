export { createClient } from './client.js'

// ─── 模块类型 ──────────────────────────────────────────────────────────

export type { SelfTestResult } from './modules/agent.js'

// ─── 错误类型 ──────────────────────────────────────────────────────────

export { errorSummary, errorText, formatErrorDetail } from './error-text.js'
export {
  isSdkError,
  SdkError,
} from './errors.js'

// ─── Schemas 类型重导出 ───────────────────────────────────────────────

export type { ConnectionStatus } from '../schemas/index.js'
