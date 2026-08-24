export function createDaemonSupervisor({ maxRestarts, startProcess, stopProcess }) {
  if (!Number.isSafeInteger(maxRestarts) || maxRestarts < 0) {
    throw new Error('maxRestarts must be a non-negative integer')
  }

  let current = null
  let stopping = false
  let restartCount = 0
  let idle = Promise.resolve()
  let rejectFailure
  const failure = new Promise((_, reject) => {
    rejectFailure = reject
  })
  failure.catch(() => {})

  const launch = () => {
    current = startProcess()
    current.once('exit', (code, signal) => {
      idle = handleExit(current, code, signal)
    })
    return current
  }

  const handleExit = async (exited, code, signal) => {
    if (current === exited) current = null
    if (stopping) return
    if (code === 0) {
      rejectFailure(new Error('Daemon exited with code 0 before teardown'))
      return
    }
    if (code === null) {
      rejectFailure(new Error(`Daemon exited from signal ${signal ?? 'unknown'}`))
      return
    }
    if (restartCount >= maxRestarts) {
      rejectFailure(new Error(`Daemon restart budget exhausted after exit code ${code}`))
      return
    }
    restartCount += 1
    launch()
  }

  return {
    failure,
    start() {
      if (current || stopping) throw new Error('Daemon supervisor cannot start in its current state')
      return launch()
    },
    async stop() {
      if (stopping) return
      stopping = true
      const child = current
      current = null
      if (child) await stopProcess(child)
      await idle
    },
    async whenIdle() {
      await idle
    },
  }
}
