/**
 * 协议类型 — 只 re-export Methods
 *
 * 旧的 ErrorCodes / ClientRequest / ServerMessage 信封类型已移除。
 * 错误码请用 'PascalCase' 字符串字面量（参见 src/errors.ts ErrorCode）。
 */

export { Methods } from './wire/methods'
