import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  portIsClosed,
  readCgroup,
  readParentPid,
  readProcessGroup,
  waitFor,
  waitForFileContent,
  waitForProcessGone,
} from '../shared/goose-verifier-process'
import { startWorkerCallbackServer } from '../shared/goose-worker-callback-server'
import {
  assertProviderToolResult,
  assertSigkillMessageEvidence,
  waitForToolCallUpdate,
} from './sigkill-evidence'
import { startSigkillProvider } from './sigkill-provider'

export type SigkillTarget = 'command' | 'grandchild'

export async function runGooseSigkillScenario(
  target: SigkillTarget,
  cgroupRoot: string,
): Promise<void> {
  mkdirSync(join(process.cwd(), 'tmp'), { recursive: true })
  const uniqueOutput = `goose-terminal-${target}-${randomUUID().slice(0, 8)}`
  const tempRoot = mkdtempSync(join(process.cwd(), 'tmp', `goose-${target}-`))
  const workdir = join(tempRoot, 'workdir')
  const barrierDir = join(workdir, '.barrier')
  mkdirSync(barrierDir, { recursive: true })
  const releaseFile = join(barrierDir, 'release')
  const commandPidFile = join(barrierDir, 'command.pid')
  const grandchildPidFile = join(barrierDir, 'grandchild.pid')
  const markerFile = join(workdir, 'marker.txt')
  const provider = await startSigkillProvider({
    commandPidFile,
    grandchildPidFile,
    releaseFile,
    markerFile,
    uniqueOutput,
  })

  const [
    { ResourceGuard },
    { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
    { runtimeWorkerRegistry },
    { SessionMessageReader },
    { SessionRegistry },
  ] = await Promise.all([
    import('../../src/resources/resource-guard'),
    import('../../src/runtime/worker/runtime-worker-factory'),
    import('../../src/runtime/worker/runtime-worker-registry'),
    import('../../src/session/message-store/sqlite-store'),
    import('../../src/session/registry'),
  ])
  const callback = await startWorkerCallbackServer(
    {
      attach: (body) =>
        runtimeWorkerRegistry.attach(body.sessionId, body.pid!, body.workerInstanceId),
      bootstrap: (body) =>
        runtimeWorkerRegistry.bootstrap(body.sessionId, body.port!, body.workerInstanceId),
      startupResult: (body) =>
        runtimeWorkerRegistry.reportStartupResult(
          body.sessionId,
          body as Parameters<typeof runtimeWorkerRegistry.reportStartupResult>[1],
          body.workerInstanceId,
        ),
      messageCommitted: (body) =>
        runtimeWorkerRegistry.reportCommitted(
          body.sessionId,
          body.committedThrough!,
          body.workerInstanceId,
        ),
    },
    `goose-sigkill-${target}`,
  )
  setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${callback.port}`)

  const scenarioNumber = target === 'command' ? 1 : 2
  const sessionId = process.pid * 10 + scenarioNumber
  const guard = new ResourceGuard(cgroupRoot)
  const scope = await guard.createScope(sessionId)
  assert.equal(guard.fallbackReason, 'cgroup-ready')
  const cgroupPath = join(cgroupRoot, 'sessions', String(sessionId))
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  registry.registerPlaceholder(sessionId, {
    taskId: sessionId,
    agentId: scenarioNumber,
    runtimeType: 'goose',
  })
  registry.attachTurnQueue(sessionId)
  let messageStorePath: string | undefined
  let primaryError: unknown
  const cleanupErrors: unknown[] = []

  try {
    const worker = await createRuntimeWorkerSession({
      registry,
      scope,
      sessionId,
      taskId: sessionId,
      agentId: scenarioNumber,
      serverUrl: `http://127.0.0.1:${callback.port}`,
      computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      workdir,
      context: undefined,
      providerEnv: {
        ANTHROPIC_AUTH_TOKEN: 'loopback-no-real-key',
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${provider.port}`,
        ANTHROPIC_MODEL: 'claude-sonnet-4-20250514',
      },
      runtimeSessionId: undefined,
      runtimeType: 'goose',
      onScopeCleanup: (id) => guard.unregisterScope(id),
    })
    messageStorePath = worker.messageStorePath
    registry.openWorkerSession({
      sessionId,
      agentId: scenarioNumber,
      taskId: sessionId,
      runtimeType: 'goose',
      runtimeSession: worker.handle,
      workerInstanceId: worker.workerInstanceId,
      messageStorePath,
    })
    await worker.activate()
    const prompt = await worker.handle.prompt({
      inputId: 'evt:verify-goose-sigkill',
      text: `SIGKILL ${target} test`,
    })
    assert.equal(prompt.disposition, 'accepted', `Prompt rejected: ${JSON.stringify(prompt)}`)
    await provider.waitForFirstConversation(30_000)

    const commandPid = Number(await waitForFileContent(commandPidFile, 30_000))
    const grandchildPid = Number(await waitForFileContent(grandchildPidFile, 30_000))
    const gatePid = readParentPid(commandPid)
    const processGroup = readProcessGroup(gatePid)
    assert.equal(readProcessGroup(commandPid), processGroup, 'command escaped Worker process group')
    assert.equal(
      readProcessGroup(grandchildPid),
      processGroup,
      'grandchild escaped Worker process group',
    )
    const expectedCgroup = cgroupPath.slice('/sys/fs/cgroup'.length)
    for (const pid of [gatePid, commandPid, grandchildPid]) {
      assert.equal(readCgroup(pid), expectedCgroup, `PID ${pid} escaped Session cgroup`)
    }
    assert.equal(readFileSync(markerFile, 'utf8').trim(), uniqueOutput)

    const readMessages = () => {
      const reader = new SessionMessageReader(sessionId, messageStorePath!)
      const messages = reader.listAfter(0, reader.maxSeq())
      reader.close()
      return messages
    }
    let toolCallId = ''
    await waitFor(
      () => {
        const toolCall = readMessages().find(
          (message) =>
            message.kind === 'raw' &&
            (message.content as Record<string, unknown>).sessionUpdate === 'tool_call',
        )
        toolCallId = toolCall
          ? String((toolCall.content as Record<string, unknown>).toolCallId)
          : ''
        return toolCallId.length > 0
      },
      10_000,
      'tool_call before SIGKILL',
    )
    assert(toolCallId, 'No tool_call found before SIGKILL')

    const targetPid = target === 'command' ? commandPid : grandchildPid
    const killAt = Date.now()
    process.kill(targetPid, 'SIGKILL')
    assert(await waitForProcessGone(targetPid, 5_000), `Target PID ${targetPid} survived SIGKILL`)
    if (!existsSync(releaseFile)) writeFileSync(releaseFile, '')

    const expectedStatus = target === 'command' ? 'failed' : 'completed'
    await waitForToolCallUpdate(readMessages, toolCallId, expectedStatus, 15_000)
    const providerToolUseId = provider.getToolUseId()
    assert(providerToolUseId, 'Provider did not record tool_use.id')
    assert.equal(provider.getToolUseResponseCount(), 1, 'Provider emitted duplicate tool_use')
    await assertProviderToolResult({
      requests: provider.requests,
      killAt,
      toolUseId: providerToolUseId,
      uniqueOutput,
      timeoutMs: 10_000,
    })
    const evidence = assertSigkillMessageEvidence(readMessages(), providerToolUseId, expectedStatus)

    await registry.close(sessionId)
    const readerAfter = new SessionMessageReader(sessionId, messageStorePath)
    const typesAfter = readerAfter.listNormalizedAfter(0).map((message) => message.contentType)
    readerAfter.close()
    assert(typesAfter.includes('SessionTerminated'), 'Missing SessionTerminated after close')
    const workerControlPort = callback.getWorkerControlPort()
    assert(workerControlPort, 'Worker did not report control port')
    assert(await portIsClosed(workerControlPort), `Worker port ${workerControlPort} remains open`)
    assert(!existsSync(cgroupPath), `Session cgroup remains: ${cgroupPath}`)
    assert(!existsSync(`${messageStorePath}.writer-lease`), 'Writer lease remains')
    assert(await waitForProcessGone(commandPid, 5_000), `command PID ${commandPid} remains`)
    assert(
      await waitForProcessGone(grandchildPid, 5_000),
      `grandchild PID ${grandchildPid} remains`,
    )
    console.log(JSON.stringify({ target, ok: true, processGroup, ...evidence }))
  } catch (error) {
    primaryError = error
  } finally {
    try {
      if (!existsSync(releaseFile)) writeFileSync(releaseFile, '')
    } catch (error) {
      cleanupErrors.push(error)
    }
    if (registry.get(sessionId))
      await registry.close(sessionId).catch((error) => cleanupErrors.push(error))
    guard.unregisterScope(sessionId)
    await callback.close().catch((error) => cleanupErrors.push(error))
    await provider.close().catch((error) => cleanupErrors.push(error))
    rmSync(tempRoot, { recursive: true, force: true })
  }
  if (primaryError || cleanupErrors.length > 0) {
    throw new AggregateError(
      primaryError ? [primaryError, ...cleanupErrors] : cleanupErrors,
      `Goose SIGKILL ${target} verification failed`,
    )
  }
}
