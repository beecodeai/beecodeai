/**
 * 协议类型 — v4 阶段只 re-export Methods
 *
 * 旧的 ErrorCodes / ClientRequest / ServerMessage 信封类型已移除。
 * 错误码请用 'PascalCase' 字符串字面量（参见 src/errors.ts ErrorCode）。
 */

export type {
  PermissionMode,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk'
export type { MethodPath, ModuleName } from './wire/methods'
export { Methods } from './wire/methods'
