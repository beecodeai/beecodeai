import { nanoid } from 'nanoid'

/**
 * 生成客户端请求 id：HTTP 的 `X-Request-Id` 与 WS upgrade 的 URL query 共用。
 * 单一来源，避免出现第二套 id 体系。
 */
export function generateRequestId(): string {
  return `app-${nanoid()}`
}
