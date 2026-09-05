export async function signalOwnedProcess(killProcess, pid, signal) {
  try {
    killProcess(pid, signal)
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error
  }
}

export async function terminateTargetApp({ execCommand, udid, bundleId }) {
  try {
    await execCommand('xcrun', ['simctl', 'terminate', udid, bundleId])
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/found nothing to terminate/i.test(message)) return
    throw error
  }
}

export async function recoverTargetAfterFailure({ stage, logout, terminate }) {
  const failures = []
  if (stage === 'login-submitted' || stage === 'authenticated') {
    try {
      await logout()
    } catch (error) {
      failures.push(new Error('Target session cleanup is incomplete', { cause: error }))
    }
  }
  try {
    await terminate()
  } catch (error) {
    failures.push(new Error('Target App termination failed', { cause: error }))
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Target App recovery failed')
}

export async function finalizeAcceptance({
  businessError,
  recoverFailure,
  cleanup,
  deleteInputs,
  publishSuccess,
}) {
  if (businessError) {
    const failures = [businessError]
    for (const action of [recoverFailure, cleanup]) {
      try {
        await action()
      } catch (error) {
        failures.push(error)
      }
    }
    throw new AggregateError(failures, 'iOS acceptance failed')
  }

  await cleanup()
  await deleteInputs()
  await publishSuccess()
}
