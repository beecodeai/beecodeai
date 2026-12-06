import { format } from 'node:util'

/**
 * Server 日志时间戳。
 *
 * 为什么在这里：Server 的 stdout/stderr 由宿主重定向进 `data/server.log`，进程自己不写时间，
 * 崩溃时只能靠文件 mtime 猜时刻。行内时间戳必须由进程自己加，宿主无法替它加。
 *
 * 格式与 daemon 侧同一契约、各自实现（不跨模块共享）：`2026-12-06 20:22:24.123+08:00`。
 */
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

/**
 * 给每一行加 `[时间]` 前缀，再写回原来的流。
 *
 * 覆盖 console.*：Bun 的 console.log 直接写 fd，绕过程序里任何 stdout 补丁（实测），
 * 所以只能在方法层改写。用 node:util 的 format 保留 %s/%d/%o 语义，输出内容不变。
 *
 * 副作用：原本是 JSON 的整行会变成 `[时间] {...}`，不再能直接 JSON.parse；全仓没有解析
 * server.log 的一方，需要解析时按行首固定宽度剥掉即可。
 */
export function installLogTimestamps(): void {
  const withTimestamp = (text: string): string =>
    `${text
      .split('\n')
      .map((line) => (line.length === 0 ? line : `[${formatNow()}] ${line}`))
      .join('\n')}\n`

  console.log = (...args: unknown[]): void => {
    process.stdout.write(withTimestamp(format(...args)))
  }
  console.info = console.log
  console.debug = console.log
  console.warn = (...args: unknown[]): void => {
    process.stderr.write(withTimestamp(format(...args)))
  }
  console.error = console.warn
}
