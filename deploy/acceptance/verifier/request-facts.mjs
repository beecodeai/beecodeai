import { readFileSync } from 'node:fs'

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

/**
 * 从 HTTP 访问日志派生请求事实。
 *
 * 产品已有逐请求访问日志：server 输出 JSON、daemon 输出文本行，
 * `deploy/acceptance` 把两者分别重定向到 <reportRoot>/server.log 与 daemon.log。
 * 验收观察请求事实直接读这两个文件，不再使用专用 fd/env 通道。
 *
 * 访问日志没有时间戳，因此事实里不带 `at`；需要顺序时按日志行追加顺序。
 */
export function parseRequestFacts(logText, endpointRole) {
  if (endpointRole !== 'server' && endpointRole !== 'daemon') {
    throw new Error(`endpointRole must be server or daemon, got ${endpointRole}`)
  }
  const parse = endpointRole === 'server' ? parseServerLine : parseDaemonLine
  const facts = []
  for (const line of logText.split('\n')) {
    if (!line) continue
    const fact = parse(line)
    if (fact) facts.push({ endpointRole, ...fact })
  }
  return facts
}

// Server 与 daemon 自 2026-12 起给每行日志加时间戳前缀（便于崩溃时对齐时刻）：
// Server 是 `[2026-12-07 02:00:00.000+08:00] {json}`，daemon 是
// `2026-12-07 02:00:00.000+08:00 [INFO] ...`。解析前剥掉这个可选前缀。
const TIMESTAMP_PREFIX =
  /^(?:\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}\] |\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2} )/

function stripTimestampPrefix(line) {
  return line.replace(TIMESTAMP_PREFIX, '')
}

function parseServerLine(line) {
  let value
  try {
    value = JSON.parse(stripTimestampPrefix(line))
  } catch {
    return undefined
  }
  if (!value || typeof value !== 'object' || value.http !== 'out') return undefined
  const { requestId, method, path, status } = value
  if (typeof requestId !== 'string' || !requestId) return undefined
  if (typeof method !== 'string' || !method) return undefined
  if (typeof path !== 'string' || !path) return undefined
  if (!Number.isSafeInteger(status)) return undefined
  return { requestId, method, path, status }
}

// [INFO] rid=<id> http=out method=<m> path=<p> status=<n> durationMs=<n> respBytes=<n>
// 非 completed 的流式响应为 ... sentBytes=<n> termination=<x>；>=400 还可能有 body 预览后缀。
const DAEMON_OUT_LINE =
  /^\[[A-Z]+\] rid=(\S+) http=out method=(\S+) path=(\S+) status=(\d+) durationMs=\d+ (?:respBytes=\d+|sentBytes=\d+ termination=\S+)(?: .*)?$/

function parseDaemonLine(line) {
  const match = DAEMON_OUT_LINE.exec(stripTimestampPrefix(line))
  if (!match) return undefined
  return { requestId: match[1], method: match[2], path: match[3], status: Number(match[4]) }
}

/** 读取一个进程的访问日志；文件尚不存在时返回空数组。 */
export function readRequestFacts({ logPath, endpointRole }) {
  let text
  try {
    text = readFileSync(logPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  return parseRequestFacts(text, endpointRole)
}

/**
 * 等待至少一条满足 predicate 的请求事实。
 *
 * 旧实现用固定 1s 窗口轮询 fd，存在竞态；访问日志是持久文件，这里按 timeoutMs
 * 持续轮询直到出现，不存在即为明确超时失败。
 */
export async function waitForRequestFact(
  read,
  predicate,
  { timeoutMs = 120_000, intervalMs = 250, label = 'Request fact' } = {},
) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const facts = (await read()) ?? []
    const matched = facts.filter(predicate)
    if (matched.length > 0) return matched
    if (Date.now() >= deadline) throw new Error(`${label} deadline exceeded`)
    await delay(intervalMs)
  }
}
