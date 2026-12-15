/**
 * beecodeai-daemon 入口 — 启动 HTTP/SSE execution service
 *
 * 环境变量：
 *   BEECODEAI_PORT / PORT — 显式监听端口；都不设时由 OS 随机分配
 *   HOST — 绑定地址（默认 127.0.0.1；Server 只经反向隧道访问）
 */

// 强制 stdout 行缓冲（当 piped 时默认 block-buffer，导致日志延迟）
import { writeSync } from 'node:fs'
import { installConsoleBridge } from './console-bridge'
import { createLineStamper } from './line-stamp'

// 时间戳在输出链路的唯一出口统一加，不要在各个 console.log 处各加一遍。
if (!process.stdout.isTTY) {
  const stampStdout = createLineStamper()
  const stampStderr = createLineStamper()
  process.stdout.write = function (
    this: typeof process.stdout,
    chunk: string | Uint8Array,
    ...args: unknown[]
  ) {
    const cb = args.find((a) => typeof a === 'function') as ((...a: unknown[]) => void) | undefined
    const encoding = args.find((a) => typeof a === 'string') as string | undefined
    const str =
      typeof chunk === 'string'
        ? chunk
        : Buffer.from(chunk).toString((encoding || 'utf8') as BufferEncoding)
    // 按行刷新到 fd 1（stdout）
    writeSync(1, stampStdout(str))
    if (cb) cb()
    return true
  } as typeof process.stdout.write
  process.stderr.write = function (
    this: typeof process.stderr,
    chunk: string | Uint8Array,
    ...args: unknown[]
  ) {
    const cb = args.find((a) => typeof a === 'function') as ((...a: unknown[]) => void) | undefined
    const encoding = args.find((a) => typeof a === 'string') as string | undefined
    const str =
      typeof chunk === 'string'
        ? chunk
        : Buffer.from(chunk).toString((encoding || 'utf8') as BufferEncoding)
    writeSync(2, stampStderr(str))
    if (cb) cb()
    return true
  } as typeof process.stderr.write

  // console.* 不走上面两个补丁（Bun 直接写 fd），必须桥接到 stdout 才能带上时间戳。
  installConsoleBridge()
}

import { buildId } from './build-id'
import { Daemon } from './daemon'
import { runDaemonProcess } from './daemon-process'
import { daemonRuntimeStatePath } from './daemon-runtime-state'
import { resolveDataPaths } from './db/data-paths'
import { assertSafeDaemonWriteTargets, resolveListenerPort } from './env-config'
import { isCompiledBunMain } from './services/self-invocation'

const port = resolveListenerPort()
const host = process.env.HOST ?? '127.0.0.1'

// 开发构建不能写部署数据目录：必须在打开数据库、读写配置、发布端口之前拦住。
// 生产服务（编译产物 + buildId）本来就写在部署根，守卫放行。
const { dataDir, dbPath } = resolveDataPaths()
try {
  assertSafeDaemonWriteTargets({
    dataDir,
    dbPath,
    buildId: buildId ?? undefined,
    compiled: isCompiledBunMain(Bun.main),
  })
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

runDaemonProcess(
  new Daemon({
    port,
    host,
    runtimeStatePath: daemonRuntimeStatePath(dataDir),
  }),
)
