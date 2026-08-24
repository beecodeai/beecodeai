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
  const exitAfterShutdown = () => {
    if (!shutdownPromise) {
      console.log('\nShutting down...')
      shutdownPromise = daemon.stop().then(
        () => processLike.exit(0),
        (error) => {
          console.error('Failed to stop daemon:', error)
          processLike.exit(1)
        },
      )
    }
    return shutdownPromise
  }

  processLike.on('SIGINT', exitAfterShutdown)
  processLike.on('SIGTERM', exitAfterShutdown)
  processLike.on('uncaughtException', (error) => {
    console.error('uncaughtException:', error)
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
