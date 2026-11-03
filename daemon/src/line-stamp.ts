/**
 * 给每一行加行首时间戳。
 *
 * 为什么需要：daemon 日志经 host 重定向落盘，进程自己不会再加时间；没有时间戳，故障时刻
 * 只能靠文件 mtime 倒推，也分不清"日志停写"和"日志本来就没有这一行"。
 *
 * 契约：输出里每一行都以时间戳开头（跨 chunk 的未完成行续着写，不重复打前缀）。
 * 代价：结构化 JSON 行也会带前缀，不再是可直接 JSON.parse 的整行；需要解析时按行首
 * 固定宽度剥掉即可（cli 的 logs 只做 tail，目前没有解析方）。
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

export function formatNow(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}
