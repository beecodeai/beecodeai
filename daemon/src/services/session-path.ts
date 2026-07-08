/**
 * session-path — 会话 PATH 前置 BIN_DIR 的单一真相源
 *
 * daemon/bin（BIN_DIR）放置 beecodeai CLI 与 command-guard wrapper。所有 runtime
 * 启动 session 时把 BIN_DIR 前置到子进程 PATH，让 agent shell 既能调 beecodeai，
 * 又让 git/gh/glab/mcporter 命中 guard wrapper。
 *
 * OpenCode/Mimo 无独立 session env，经 daemon 全局 process.env.PATH 继承（见 index.ts），
 * 不走本助手。
 */
import { BIN_DIR } from './exec-utils'

/**
 * 把 BIN_DIR 前置到 PATH。
 *
 * @param basePath - 基础 PATH，缺省用 process.env.PATH
 * @returns `${BIN_DIR}:${basePath}`；basePath 为空时仅返回 BIN_DIR（不产生尾随冒号）
 */
export function prependBinDir(basePath?: string): string {
  const base = basePath ?? process.env.PATH ?? ''
  return base ? `${BIN_DIR}:${base}` : BIN_DIR
}
