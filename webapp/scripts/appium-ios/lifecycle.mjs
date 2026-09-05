export async function waitForWebViewContext({
  getContexts,
  switchContext,
  timeoutMs = 10_000,
  pollMs = 500,
  now = Date.now,
  delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
}) {
  const deadline = now() + timeoutMs
  while (true) {
    const context = (await getContexts()).map(String).find((item) => item.startsWith('WEBVIEW'))
    if (context) {
      await switchContext(context)
      return context
    }
    if (now() >= deadline)
      throw new Error(`WEBVIEW context did not become ready within ${timeoutMs}ms`)
    await delay(pollMs)
  }
}

export async function stopOwnedProcesses({
  listOwnedProcesses,
  terminateProcess,
  timeoutMs = 10_000,
  pollMs = 250,
  now = Date.now,
  delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
}) {
  const deadline = now() + timeoutMs
  let processes
  while (true) {
    processes = await listOwnedProcesses()
    if (processes.length === 0) return
    if (now() >= deadline) break
    await delay(pollMs)
  }
  for (const process of processes) await terminateProcess(process.pid)

  const forcedDeadline = now() + timeoutMs
  while (true) {
    const remaining = await listOwnedProcesses()
    if (remaining.length === 0) return
    if (now() >= forcedDeadline) {
      throw new Error(`Owned WebDriverAgent process cleanup failed (${remaining.length} remaining)`)
    }
    await delay(pollMs)
  }
}

export async function waitForProcessExit(
  child,
  timeoutMs,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
) {
  if (!child || child.exitCode !== null) return
  await new Promise((resolve, reject) => {
    let settled = false
    const settle = (error) => {
      if (settled) return
      settled = true
      clearTimer(timeout)
      child.off('exit', onExit)
      if (error) reject(error)
      else resolve()
    }
    const onExit = () => settle()
    const timeout = setTimer(
      () => settle(new Error('Process did not exit within its cleanup timeout')),
      timeoutMs,
    )
    child.once('exit', onExit)
    if (child.exitCode !== null) settle()
  })
}

export async function cleanupToolchain({
  stopClients,
  closeLogHandle,
  terminateAppium,
  waitAppium,
  recoverAppium,
  stopWda,
  uninstallWda,
  removeTools,
}) {
  const failures = []
  for (const action of [
    stopClients,
    closeLogHandle,
    terminateAppium,
    waitAppium,
    recoverAppium,
    stopWda,
    uninstallWda,
    removeTools,
  ]) {
    try {
      await action()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'iOS automation cleanup failed')
}
