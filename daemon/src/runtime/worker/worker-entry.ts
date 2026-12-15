import { loadWorkerSession } from './worker-entry-adapter'
import { createWorkerServer } from './worker-server'

function arg(argv: string[], name: string): string {
  const index = argv.indexOf(name)
  const value = index >= 0 ? argv[index + 1] : undefined
  if (!value) throw new Error(`missing ${name}`)
  return value
}

export async function runWorkerEntry(argv: string[]): Promise<void> {
  const sessionId = Number(arg(argv, '--session-id'))
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) throw new Error('invalid --session-id')
  const daemonBaseUrl = arg(argv, '--daemon-url')
  const workerInstanceId = arg(argv, '--worker-instance-id')

  const worker = createWorkerServer({
    sessionId,
    workerInstanceId,
    daemonBaseUrl,
    loadSession: loadWorkerSession,
  })

  await worker.start()
  await worker.closed
  // 控制面关闭后这个进程没有别的工作：显式退出，别让残留的 socket/定时器把进程
  // 拖到运行时的空闲超时（实测 mimo serve 被 SIGKILL 后要 ~24s 才退出，期间
  // session cgroup 和 Worker 槽位一直被占着）。
  process.exit(0)
}
