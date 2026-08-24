export function createDaemonSupervisor({ maxRestarts, startProcess, stopProcess, onStart = () => {} }) {
  if (!Number.isSafeInteger(maxRestarts) || maxRestarts < 0) {
    throw new Error('maxRestarts must be a non-negative integer')
  }

  let current = null
  let stopping = false
  let restartCount = 0
  let idle = Promise.resolve()
  let startBookkeeping = Promise.resolve()
  let rejectFailure
  const failure = new Promise((_, reject) => {
    rejectFailure = reject
  })
  failure.catch(() => {})

  const launch = () => {
    current = startProcess()
    const launched = current
    startBookkeeping = Promise.resolve().then(() => onStart(launched, restartCount))
    startBookkeeping.catch(rejectFailure)
    launched.once('exit', (code, signal) => {
      idle = startBookkeeping.then(
        () => handleExit(launched, code, signal),
        () => {},
      )
    })
    return launched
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
    await startBookkeeping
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
      await startBookkeeping.catch(() => {})
    },
    async whenReady() {
      await startBookkeeping
    },
    async whenIdle() {
      await idle
      await startBookkeeping
    },
  }
}
