import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type ProcessSnapshot,
  portIsClosed,
  processExists,
  readCgroup,
  readParentPid,
  snapshotProcesses,
  waitFor,
  waitForFileContent,
} from '../shared/goose-verifier-process'
import { startWorkerCallbackServer } from '../shared/goose-worker-callback-server'
import { assertLoopbackEvidence } from './loopback-evidence'
import { startLoopbackProvider } from './loopback-provider'
import {
  type GooseLoopbackMode,
  type GooseLoopbackTool,
  LoopbackToolFixture,
} from './loopback-tool-fixture'

interface LoopbackScenarioOptions {
  cgroupRoot: string
  mode: GooseLoopbackMode
  tool: GooseLoopbackTool
}

export async function runGooseLoopbackScenario(options: LoopbackScenarioOptions): Promise<void> {
  mkdirSync(join(process.cwd(), 'tmp'), { recursive: true })
  const tempRoot = mkdtempSync(join(process.cwd(), 'tmp', 'goose-loopback-'))
  process.env.BEECODEAI_DIR = tempRoot
  const sessionId = process.pid * 10 + 1
  const workdir = join(tempRoot, 'workdir')
  const barrierDir = join(workdir, '.goose-loopback-barrier')
  mkdirSync(barrierDir, { recursive: true })

  const uniqueOutput = `goose-loopback-tool-${randomUUID().slice(0, 8)}`
  const uniqueError = `${uniqueOutput}-stderr`
  const releaseFile = join(barrierDir, 'release')
  const commandPidFile = join(barrierDir, 'command.pid')
  const grandchildPidFile = join(barrierDir, 'grandchild.pid')
  const markerFile = join(workdir, 'loopback-marker.txt')
  const readFixtureFile = join(workdir, 'read-fixture.txt')
  const editorFileName = 'editor-fixture.txt'
  const editorFile = join(workdir, editorFileName)
  const writtenFileName = `written-${uniqueOutput}.txt`
  const writtenFile = join(workdir, writtenFileName)
  const initialEditorContent = `before-${uniqueOutput}`
  const editedContent = `after-${uniqueOutput}`
  writeFileSync(editorFile, initialEditorContent)
  writeFileSync(readFixtureFile, `header\n${uniqueOutput}\nfooter\n`)

  const fixture = new LoopbackToolFixture({
    mode: options.mode,
    tool: options.tool,
    commandPidFile,
    grandchildPidFile,
    releaseFile,
    markerFile,
    readFixtureFile,
    uniqueOutput,
    uniqueError,
    writtenFileName,
    writtenFile,
    editorFileName,
    editorFile,
    initialEditorContent,
    editedContent,
  })
  const provider = await startLoopbackProvider({
    uniqueOutput,
    buildToolInvocation: () => fixture.buildInvocation(),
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
    'goose-loopback',
  )
  setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${callback.port}`)

  const guard = new ResourceGuard(options.cgroupRoot)
  const scope = await guard.createScope(sessionId)
  assert.equal(guard.fallbackReason, 'cgroup-ready', `cgroup unavailable: ${guard.fallbackReason}`)
  const cgroupPath = join(options.cgroupRoot, 'sessions', String(sessionId))
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  registry.registerPlaceholder(sessionId, { taskId: sessionId, agentId: 1, runtimeType: 'goose' })
  registry.attachTurnQueue(sessionId)
  let messageStorePath: string | undefined
  let processTree: ProcessSnapshot[] = []
  let residualBeforeClose: ProcessSnapshot[] = []

  try {
    const worker = await createRuntimeWorkerSession({
      registry,
      scope,
      serverUrl: `http://127.0.0.1:${callback.port}`,
      computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      sessionId,
      taskId: sessionId,
      agentId: 1,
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
      agentId: 1,
      taskId: sessionId,
      runtimeType: 'goose',
      runtimeSession: worker.handle,
      workerInstanceId: worker.workerInstanceId,
      messageStorePath,
    })
    await worker.activate()
    const prompt = await worker.handle.prompt({
      inputId: 'evt:verify-goose-loopback',
      text: 'Run the loopback shell command.',
    })
    assert.equal(prompt.disposition, 'accepted', `Goose rejected prompt: ${JSON.stringify(prompt)}`)
    const firstConversation = await provider.waitForFirstConversation(30_000)
    assert(firstConversation.events.includes('tool_use'), 'First conversation should be tool_use')

    if (fixture.isShell) {
      const commandPid = Number(await waitForFileContent(commandPidFile, 30_000))
      const grandchildPid = Number(await waitForFileContent(grandchildPidFile, 30_000))
      processTree = snapshotProcesses([readParentPid(commandPid), commandPid, grandchildPid])
      const expectedCgroup = cgroupPath.slice('/sys/fs/cgroup'.length)
      assert(
        processTree.every((item) => item.cgroup === expectedCgroup),
        `Process escaped session cgroup: ${JSON.stringify(processTree)}`,
      )
      // 命令先写 command.pid/grandchild.pid，rg/cat/sed 之后才写 marker；看到 pid 就立刻读会和
      // 脚本执行赛跑（夜间 CI 实测 1.7s 内就读了、本地 6s 才读到，同一竞态两种结果）。等内容出现再断言。
      assert.equal((await waitForFileContent(markerFile, 30_000)).trim(), uniqueOutput)
      assert.equal(
        (await waitForFileContent(join(workdir, 'relative-marker.txt'), 30_000)).trim(),
        uniqueOutput,
      )
      if (options.tool === 'shell' || options.tool === 'shell-read') writeFileSync(releaseFile, '')
      if (options.tool === 'shell-interrupt') await worker.handle.interrupt()
    }

    if (options.tool !== 'shell-interrupt') {
      await waitFor(() => provider.getCounts().conversation >= 2, 30_000, 'second conversation')
    }
    await waitFor(
      () => hasTurnEnded(SessionMessageReader, sessionId, messageStorePath!),
      30_000,
      'TurnEnded',
    )
    residualBeforeClose = processTree.filter(({ pid }) => processExists(pid))
    const expectedCgroup = cgroupPath.slice('/sys/fs/cgroup'.length)
    assert(
      residualBeforeClose.every(({ pid }) => readCgroup(pid) === expectedCgroup),
      `Residual process escaped session cgroup: ${JSON.stringify(residualBeforeClose)}`,
    )
    await registry.close(sessionId)
    await waitFor(
      () => processTree.every(({ pid }) => !processExists(pid)),
      10_000,
      `${options.tool} process tree cleanup after Session close`,
    )
    assert(!existsSync(cgroupPath), `Session cgroup remains: ${cgroupPath}`)
    assert(!existsSync(`${messageStorePath}.writer-lease`), 'Writer lease remains')

    const reader = new SessionMessageReader(sessionId, messageStorePath)
    const messages = reader.listAfter(0, reader.maxSeq())
    const normalizedTypes = reader.listNormalizedAfter(0).map((message) => message.contentType)
    reader.close()
    const evidence = assertLoopbackEvidence({
      messages,
      normalizedTypes,
      recordedRequests: provider.recordedRequests,
      verifiedToolResult: provider.getVerifiedToolResult(),
      expectedToolEvidence: fixture.expectedEvidence(),
      uniqueError,
      workdir,
      mode: options.mode,
      tool: options.tool,
      counts: provider.getCounts(),
    })
    const workerControlPort = callback.getWorkerControlPort()
    assert(workerControlPort, 'Worker did not report a control port')
    const finalPortClosed = await portIsClosed(workerControlPort)
    assert(finalPortClosed, `Worker control port ${workerControlPort} not closed`)
    console.log(
      JSON.stringify({
        ok: true,
        scenario: `loopback-anthropic-sse-${options.tool}-${options.mode}`,
        ...provider.getCounts(),
        ...evidence,
        processTree,
        residualBeforeClose,
        normalizedTypes,
        diskEffectVerified: fixture.verifyDiskEffect(),
        portClosed: finalPortClosed,
        workerControlPort,
      }),
    )
  } finally {
    try {
      if (!existsSync(releaseFile)) writeFileSync(releaseFile, '')
    } catch {
      // Best-effort release preserves the primary verification error.
    }
    if (registry.get(sessionId)) await registry.close(sessionId)
    guard.unregisterScope(sessionId)
    await callback.close()
    await provider.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

function hasTurnEnded(
  Reader: typeof import('../../src/session/message-store/sqlite-store').SessionMessageReader,
  sessionId: number,
  path: string,
): boolean {
  const reader = new Reader(sessionId, path)
  const messages = reader.listAfter(0, reader.maxSeq())
  reader.close()
  return messages.some(
    (message) =>
      message.kind === 'raw' &&
      message.contentType === 'control_fact' &&
      JSON.stringify(message.content).includes('TurnEnded'),
  )
}
