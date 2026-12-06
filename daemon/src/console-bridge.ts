import { format } from 'node:util'

const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const

/**
 * 把 console.* 改写成「格式化后的文本 + 换行」写 stdout，交给 line-stamp 打时间戳。
 *
 * 为什么需要：Bun 1.4.5 的 console.log 直接写 fd，绕过 process.stdout.write 的补丁
 * （实测：补丁后 console.log 无前缀、process.stdout.write 有前缀）。daemon 的日志大多
 * 走 console.log，不桥接就永远没有时间戳。
 *
 * 用 node:util 的 format 保留 %s/%d/%o 语义：输出内容与原来一致，只换写出通道。
 */
export function installConsoleBridge(): void {
  for (const method of METHODS) {
    console[method] = (...args: unknown[]): void => {
      process.stdout.write(`${format(...args)}\n`)
    }
  }
}
