/**
 * 给每一行加行首时间戳。
 *
 * 为什么需要：daemon 日志经 host 重定向落盘，进程自己不会再加时间；没有时间戳，故障时刻
 * 只能靠文件 mtime 倒推，也分不清"日志停写"和"日志本来就没有这一行"。
 *
 * 契约：输出里每一行都以时间戳开头（跨 chunk 的未完成行续着写，不重复打前缀）。
 * 格式：本地时间 + 毫秒 + 时区偏移，如 `2026-12-06 20:22:24.123+08:00`，与 Server 侧一致，
 * 便于同一事件跨进程对齐。代价：结构化 JSON 行也会带前缀，不再是可直接 JSON.parse 的整行；
 * 需要解析时按行首固定宽度剥掉即可（cli 的 logs 只做 tail，目前没有解析方）。
 */
export function createLineStamper(now: () => string = formatNow): (text: string) => string {
  let atLineStart = true
  return (text) => {
    // 空写入是常态（flush 时机导致），不能让它把行首状态改掉，
    // 否则紧接着的第一行会丢掉时间戳。
    if (text.length === 0) return text
    const parts = text.split('\n')
    const stamped = parts.map((line, index) => {
      // 结尾的换行会 split 出空串，它不是"一行空内容"，不加时间戳。
      if (index === parts.length - 1 && line === '') return line
      return index > 0 || atLineStart ? `${now()} ${line}` : line
    })
    atLineStart = text.endsWith('\n')
    return stamped.join('\n')
  }
}

/** 本地时区偏移（如 +08:00），按给定时刻算，避免夏令时下写死。 */
function offsetText(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const minutes = -date.getTimezoneOffset()
  const sign = minutes >= 0 ? '+' : '-'
  const abs = Math.abs(minutes)
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

export function formatNow(date: Date = new Date()): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.` +
    `${pad(date.getMilliseconds(), 3)}${offsetText(date)}`
  )
}
