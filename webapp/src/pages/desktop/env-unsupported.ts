/**
 * 「环境不支持托管 Docker」的业务码判断。
 *
 * 只认本次操作返回的结构化错误码（Rust 侧 CommandError.code）：
 * 不用中文文案匹配，也不用刷新后的环境状态兜底——否则普通失败（例如配置不可读）
 * 会被错误地改写为「换个 WSL 环境」。
 */
export const ENV_UNSUPPORTED_CODE = 'env_unsupported'

/** 与安装器 / Rust 侧同一句用户文案（不含 systemd / PID 1 这类术语）。 */
export const ENV_UNSUPPORTED_TEXT =
  '这台电脑的 WSL 不能自动安装或启动 Docker，无法继续安装或启动服务。请改用标准 Ubuntu 的 WSL2 环境后重试；需要帮助可以查看安装指引。'

export function isEnvUnsupported(cause: unknown): boolean {
  if (cause && typeof cause === 'object' && 'code' in cause) {
    return (cause as { code?: unknown }).code === ENV_UNSUPPORTED_CODE
  }
  return false
}
