export interface DaemonProcess {
  start(): Promise<void>
  stop(): Promise<void>
}

export interface ProcessLike {
  on(event: string, listener: (...args: never[]) => void): unknown
  exit(code: number): never | undefined
}

export function scheduleAbnormalExit(
  processLike: Pick<ProcessLike, 'exit'> = process,
  defer: (callback: () => void) => unknown = setImmediate,
): void {
  defer(() => processLike.exit(1))
}

export function runDaemonProcess(daemon: DaemonProcess, processLike: ProcessLike = process): void {
  let shutdownPromise: Promise<void> | null = null
  // 生命周期日志：退出原因和退出码必须落一条，否则事后只知道"日志没了"。
  const exitAfterShutdown = (signal: string) => {
    if (!shutdownPromise) {
      console.log(`[daemon] shutdown signal=${signal}`)
      shutdownPromise = daemon.stop().then(
        () => {
          console.log('[daemon] exit code=0 reason=signal')
          processLike.exit(0)
        },
        (error) => {
          console.error('Failed to stop daemon:', error)
          console.error('[daemon] exit code=1 reason=shutdown-failed')
          processLike.exit(1)
        },
      )
    }
    return shutdownPromise
  }

  processLike.on('SIGINT', () => exitAfterShutdown('SIGINT'))
  processLike.on('SIGTERM', () => exitAfterShutdown('SIGTERM'))
  processLike.on('uncaughtException', (error) => {
    console.error('uncaughtException:', error)
    console.error('[daemon] exit code=1 reason=uncaughtException')
    setImmediate(() => processLike.exit(1))
  })
  processLike.on('unhandledRejection', (reason) => {
    console.error('unhandledRejection:', reason)
  })

  void daemon.start().catch((error) => {
    console.error('Failed to start daemon:', error)
    processLike.exit(1)
  })
}
