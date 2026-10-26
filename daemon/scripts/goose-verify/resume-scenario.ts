import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { portIsClosed, waitFor } from '../shared/goose-verifier-process'
import { startWorkerCallbackServer } from '../shared/goose-worker-callback-server'
import { startResumeProvider } from './resume-provider'

interface ResumeScenarioOptions {
  cgroupRoot: string
  sessionId: number
  taskId: number
  tempRoot: string
  uniqueOutput: string
}

export async function runGooseResumeScenario(options: ResumeScenarioOptions): Promise<unknown> {
  const workdir = join(options.tempRoot, 'workdir')
  mkdirSync(workdir, { recursive: true })
  const provider = await startResumeProvider({ uniqueOutput: options.uniqueOutput })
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
    'goose-resume',
  )
  setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${callback.port}`)
  const guard = new ResourceGuard(options.cgroupRoot)
  const providerEnv = {
    ANTHROPIC_AUTH_TOKEN: 'loopback-no-real-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${provider.port}`,
    ANTHROPIC_MODEL: 'claude-sonnet-4-20250514',
  }
  let messageStorePath = ''
  let runtimeSessionId = ''
  let beforeResumeSeq = 0

  try {
    {
      const scope = await guard.createScope(options.sessionId)
      const registry = new SessionRegistry({ idleTimeoutMs: 0 })
      registry.registerPlaceholder(options.sessionId, {
        taskId: options.taskId,
        agentId: options.taskId,
        runtimeType: 'goose',
      })
      registry.attachTurnQueue(options.sessionId)
      try {
        const worker = await createRuntimeWorkerSession({
          registry,
          scope,
          serverUrl: `http://127.0.0.1:${callback.port}`,
          computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          sessionId: options.sessionId,
          taskId: options.taskId,
          agentId: options.taskId,
          workdir,
          context: undefined,
          providerEnv,
          runtimeSessionId: undefined,
          runtimeType: 'goose',
          onScopeCleanup: (id) => guard.unregisterScope(id),
        })
        messageStorePath = worker.messageStorePath
        runtimeSessionId = worker.handle.runtimeSessionId
        registry.openWorkerSession({
          sessionId: options.sessionId,
          agentId: options.taskId,
          taskId: options.taskId,
          runtimeType: 'goose',
          runtimeSession: worker.handle,
          workerInstanceId: worker.workerInstanceId,
          messageStorePath,
        })
        await worker.activate()
        await worker.handle.prompt({
          inputId: 'evt:verify-goose-resume-1',
          text: 'Run the resume verification command.',
        })
        await waitForTurnEnded(SessionMessageReader, options.sessionId, messageStorePath, 1)
      } finally {
        if (registry.get(options.sessionId)) await registry.close(options.sessionId)
      }
    }

    const beforeReader = new SessionMessageReader(options.sessionId, messageStorePath)
    beforeResumeSeq = beforeReader.maxSeq()
    const beforeMessages = beforeReader.listAfter(0, beforeResumeSeq)
    const toolCallIds = rawToolCallIds(beforeMessages)
    beforeReader.close()
    assert.equal(
      toolCallIds.length,
      1,
      `Phase one must persist exactly one tool call: ${JSON.stringify(beforeMessages)}`,
    )

    {
      const scope = await guard.createScope(options.sessionId)
      const registry = new SessionRegistry({ idleTimeoutMs: 0 })
      registry.registerPlaceholder(options.sessionId, {
        taskId: options.taskId,
        agentId: options.taskId,
        runtimeType: 'goose',
      })
      registry.attachTurnQueue(options.sessionId)
      try {
        const worker = await createRuntimeWorkerSession({
          registry,
          scope,
          serverUrl: `http://127.0.0.1:${callback.port}`,
          computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          sessionId: options.sessionId,
          taskId: options.taskId,
          agentId: options.taskId,
          workdir,
          context: undefined,
          providerEnv,
          runtimeSessionId,
          runtimeType: 'goose',
          onScopeCleanup: (id) => guard.unregisterScope(id),
        })
        registry.openWorkerSession({
          sessionId: options.sessionId,
          agentId: options.taskId,
          taskId: options.taskId,
          runtimeType: 'goose',
          runtimeSession: worker.handle,
          workerInstanceId: worker.workerInstanceId,
          messageStorePath,
        })
        await worker.activate()
        const replayReader = new SessionMessageReader(options.sessionId, messageStorePath)
        const afterLoadSeq = replayReader.maxSeq()
        replayReader.close()
        assert.equal(
          afterLoadSeq,
          beforeResumeSeq,
          'session/load replay wrote duplicate Bee messages',
        )

        await worker.handle.prompt({
          inputId: 'evt:verify-goose-resume-2',
          text: 'Verify the resumed Goose session.',
        })
        await waitForTurnEnded(SessionMessageReader, options.sessionId, messageStorePath, 2)
        assert(provider.resumeHistoryVerified(), 'Resumed provider request is missing tool history')
      } finally {
        if (registry.get(options.sessionId)) await registry.close(options.sessionId)
      }
    }

    const finalReader = new SessionMessageReader(options.sessionId, messageStorePath)
    const finalSeq = finalReader.maxSeq()
    const finalToolCallIds = rawToolCallIds(finalReader.listAfter(0, finalSeq))
    finalReader.close()
    assert.deepEqual(finalToolCallIds, toolCallIds, 'Resume duplicated an existing toolCallId')
    assert(!existsSync(`${messageStorePath}.writer-lease`), 'Writer lease remains')
    const workerControlPort = callback.getWorkerControlPort()
    assert(workerControlPort, 'Worker did not report a control port')
    assert(await portIsClosed(workerControlPort), 'Worker control port remains open')
    return {
      ok: true,
      scenario: 'goose-resume-replay',
      runtimeSessionId,
      beforeResumeSeq,
      finalSeq,
      toolCallId: toolCallIds[0],
      conversationCount: provider.conversationCount(),
      resumeHistoryVerified: provider.resumeHistoryVerified(),
    }
  } finally {
    guard.unregisterScope(options.sessionId)
    await callback.close()
    await provider.close()
  }
}

async function waitForTurnEnded(
  Reader: typeof import('../../src/session/message-store/sqlite-store').SessionMessageReader,
  sessionId: number,
  path: string,
  expectedCount: number,
): Promise<void> {
  await waitFor(
    () => {
      const reader = new Reader(sessionId, path)
      const messages = reader.listAfter(0, reader.maxSeq())
      reader.close()
      return (
        messages.filter(
          (message) =>
            message.kind === 'raw' && JSON.stringify(message.content).includes('TurnEnded'),
        ).length >= expectedCount
      )
    },
    30_000,
    `${expectedCount} TurnEnded facts`,
  )
}

function rawToolCallIds(messages: Array<{ kind: string; content: unknown }>): string[] {
  return messages.flatMap((message) => {
    if (message.kind !== 'raw' || !message.content || typeof message.content !== 'object') return []
    const content = message.content as Record<string, unknown>
    return content.sessionUpdate === 'tool_call' && typeof content.toolCallId === 'string'
      ? [content.toolCallId]
      : []
  })
}
