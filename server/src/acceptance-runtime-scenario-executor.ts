import type { JSONType } from 'zod'
import type { AcceptanceRunRecord } from './acceptance-contract.js'
import type { AcceptanceFixture } from './acceptance-fixture-shared.js'
import {
  hasCompletedTurn,
  hasInterruptedResult,
  hasSessionTerminal,
  maxEventSeq,
  taskEventsResponse,
} from './acceptance-runtime-observation.js'
import {
  acceptanceFollowUpToolPrompt,
  acceptanceRecoveryPrompt,
} from './acceptance-runtime-prompts.js'
import type {
  AcceptanceScenarioExecutorOptions,
  AcceptanceScenarioFixtureLifecycle,
  AcceptanceScenarioProductClient,
} from './acceptance-runtime-scenario-contract.js'
import { subscribeAcceptanceSessionWhenReady } from './acceptance-runtime-subscription.js'
import type { RuntimeSuiteScenarioExecutor } from './runtime-suite-driver.js'
import { sessionStatusItemResponse } from './transient-schemas.js'
import { parseWorkfileRef } from './workfile-ref.js'
export class AcceptanceRuntimeScenarioExecutor implements RuntimeSuiteScenarioExecutor {
  private readonly now: () => number
  private readonly requestId: () => string
  private readonly timeoutMs: number
  private readonly pollMs: number
  constructor(
    private readonly fixtures: AcceptanceScenarioFixtureLifecycle,
    private readonly client: AcceptanceScenarioProductClient,
    options: AcceptanceScenarioExecutorOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.requestId = options.requestId ?? (() => crypto.randomUUID())
    this.timeoutMs = options.timeoutMs ?? 120_000
    this.pollMs = options.pollMs ?? 100
  }
  async run(input: Parameters<RuntimeSuiteScenarioExecutor['run']>[0]): Promise<JSONType> {
    const fixture = await this.fixtures.createCaseFixture({
      runId: input.run.id,
      caseId: input.acceptanceCase.id,
      now: this.now(),
    })
    const events: unknown[] = []
    let subscription: Awaited<
      ReturnType<AcceptanceScenarioProductClient['subscribeSession']>
    > | null = null
    let closed = false
    let evidence: JSONType | undefined
    let scenarioError: unknown
    try {
      await this.client.comment(fixture.taskId, input.acceptanceCase.prompt, input.signal)
    } catch (error) {
      scenarioError = error
    }
    try {
      subscription = await subscribeAcceptanceSessionWhenReady(
        this.client,
        {
          sessionId: fixture.sessionId,
          lastSeq: 0,
          onEvent: (event) => {
            events.push(event)
          },
          signal: input.signal,
        },
        { now: this.now, timeoutMs: this.timeoutMs, pollMs: this.pollMs },
      )
      if (!scenarioError) {
        if (input.acceptanceCase.scenario === 'kickoff')
          evidence = await this.kickoff(fixture, input, events)
        else if (input.acceptanceCase.scenario === 'follow-up-and-tool')
          evidence = await this.followUpAndTool(fixture, input, events)
        else if (input.acceptanceCase.scenario === 'interrupt-and-continue')
          evidence = await this.interruptAndContinue(fixture, input, events)
        else if (input.acceptanceCase.scenario === 'close-and-cleanup') {
          evidence = await this.closeScenario(fixture, input, events)
          closed = true
        } else
          throw new Error(`Unsupported Runtime suite scenario: ${input.acceptanceCase.scenario}`)
      }
    } catch (error) {
      scenarioError = scenarioError
        ? new AggregateError([scenarioError, error], 'Scenario startup failed more than once')
        : error
    }
    try {
      if (!closed) {
        await this.client.close(fixture.sessionId, input.signal)
        if (subscription)
          await this.waitFor(
            () => hasSessionTerminal(events, fixture.sessionId, 'closed'),
            'closed Session terminal',
            input.signal,
          )
      }
      await this.waitFor(
        async () => {
          const status = sessionStatusItemResponse.parse(
            await this.client.sessionStatus(fixture.sessionId, input.signal),
          )
          return status.lastStatus === 'ended'
        },
        'canonical ended Session ACK',
        input.signal,
      )
      await this.fixtures.cleanupFixture({
        runId: input.run.id,
        taskId: fixture.taskId,
        sessionId: fixture.sessionId,
        requestId: this.requestId(),
        now: this.now(),
        signal: input.signal,
      })
    } catch (cleanupError) {
      if (!scenarioError) throw cleanupError
      throw new AggregateError([scenarioError, cleanupError], 'Scenario and cleanup both failed')
    } finally {
      await subscription?.close().catch(() => undefined)
    }
    if (scenarioError) throw scenarioError
    if (evidence === undefined) throw new Error('Acceptance scenario produced no evidence')
    return evidence
  }
  cleanupRun(run: AcceptanceRunRecord, signal: AbortSignal): Promise<void> {
    return this.fixtures.cleanupRun({
      runId: run.id,
      requestId: this.requestId(),
      now: this.now(),
      signal,
    })
  }
  private async kickoff(
    fixture: AcceptanceFixture,
    input: Parameters<RuntimeSuiteScenarioExecutor['run']>[0],
    events: unknown[],
  ): Promise<JSONType> {
    await this.waitForAgentComment(fixture, input.nonce, input.signal)
    await this.waitFor(
      () => hasCompletedTurn(events, fixture.sessionId, 0),
      'completed turn',
      input.signal,
    )
    const status = sessionStatusItemResponse.parse(
      await this.client.sessionStatus(fixture.sessionId, input.signal),
    )
    const checkpoint = status.checkpoint
    if (
      !checkpoint?.runtimeSessionId ||
      checkpoint.runtimeType !== input.target.runtimeType ||
      checkpoint.taskId !== fixture.taskId ||
      checkpoint.agentId !== fixture.agentId
    )
      throw new Error('Runtime Session checkpoint identity is incomplete or inconsistent')
    return {
      agentComment: input.nonce,
      turnOutcome: 'completed',
      runtimeType: checkpoint.runtimeType,
      runtimeSessionId: checkpoint.runtimeSessionId,
      lastConsumedEventId: checkpoint.lastConsumedEventId,
    }
  }
  private async followUpAndTool(
    fixture: AcceptanceFixture,
    input: Parameters<RuntimeSuiteScenarioExecutor['run']>[0],
    events: unknown[],
  ): Promise<JSONType> {
    await this.waitForAgentComment(fixture, `${input.nonce}-ready`, input.signal)
    await this.waitFor(
      () => hasCompletedTurn(events, fixture.sessionId, 0),
      'first turn',
      input.signal,
    )
    const baseline = maxEventSeq(events)
    const workfileNonce = `${input.nonce}-workfile`
    await this.client.comment(
      fixture.taskId,
      acceptanceFollowUpToolPrompt(workfileNonce),
      input.signal,
    )
    const ref = await this.waitForAgentWorkfile(fixture, input.signal)
    await this.waitFor(
      () => hasCompletedTurn(events, fixture.sessionId, baseline),
      'second turn',
      input.signal,
    )
    const location = parseWorkfileRef(ref)
    const content = await this.client.readWorkfile(ref, input.signal)
    if (content.trim() !== workfileNonce) throw new Error('Workfile content does not match nonce')
    await this.fixtures.recordWorkfile({
      runId: input.run.id,
      taskId: fixture.taskId,
      workfileId: location.id,
      now: this.now(),
    })
    return { turnsCompleted: 2, workfileId: location.id, workfileContent: content.trim() }
  }
  private async interruptAndContinue(
    fixture: AcceptanceFixture,
    input: Parameters<RuntimeSuiteScenarioExecutor['run']>[0],
    events: unknown[],
  ): Promise<JSONType> {
    await this.waitForAgentComment(fixture, `${input.nonce}-started`, input.signal)
    const interruptBaseline = maxEventSeq(events)
    await this.client.interrupt(fixture.sessionId, input.signal)
    await this.waitFor(
      () =>
        hasInterruptedResult(events, fixture.sessionId, interruptBaseline) &&
        hasCompletedTurn(events, fixture.sessionId, interruptBaseline),
      'interrupted result and durable turn end',
      input.signal,
    )
    const baseline = maxEventSeq(events)
    const recovery = `${input.nonce}-recovered`
    await this.client.comment(fixture.taskId, acceptanceRecoveryPrompt(recovery), input.signal)
    await this.waitForAgentComment(fixture, recovery, input.signal)
    await this.waitFor(
      () => hasCompletedTurn(events, fixture.sessionId, baseline),
      'recovery turn',
      input.signal,
    )
    return { interrupted: true, recoveryComment: recovery, recoveryOutcome: 'completed' }
  }
  private async closeScenario(
    fixture: AcceptanceFixture,
    input: Parameters<RuntimeSuiteScenarioExecutor['run']>[0],
    events: unknown[],
  ): Promise<JSONType> {
    await this.waitForAgentComment(fixture, input.nonce, input.signal)
    await this.waitFor(
      () => hasCompletedTurn(events, fixture.sessionId, 0),
      'completed turn',
      input.signal,
    )
    await this.client.close(fixture.sessionId, input.signal)
    await this.waitFor(
      () => hasSessionTerminal(events, fixture.sessionId, 'closed'),
      'closed Session terminal',
      input.signal,
    )
    return { agentComment: input.nonce, terminalReason: 'closed' }
  }
  private async waitForAgentComment(
    fixture: AcceptanceFixture,
    content: string,
    signal: AbortSignal,
  ): Promise<void> {
    await this.waitFor(
      async () => {
        const events = await this.agentEvents(fixture, signal)
        return events.some((event) => event.content === content)
      },
      `Agent comment ${content}`,
      signal,
    )
  }
  private async waitForAgentWorkfile(
    fixture: AcceptanceFixture,
    signal: AbortSignal,
  ): Promise<string> {
    return this.waitFor(
      async () => {
        const events = await this.agentEvents(fixture, signal)
        for (const event of events) {
          const ref = event.content?.match(/mention:\/\/workfile\/\d+\/\d+\.[A-Za-z0-9]+/)?.[0]
          if (ref) return ref
        }
        return false
      },
      'Agent Workfile comment',
      signal,
    )
  }
  private async agentEvents(fixture: AcceptanceFixture, signal: AbortSignal) {
    const events = taskEventsResponse.parse(await this.client.taskEvents(fixture.taskId, 0, signal))
    return events.items.filter(
      (event) => event.authorType === 'agent' && event.authorId === fixture.agentId,
    )
  }
  private async waitFor<T>(
    check: () => T | false | Promise<T | false>,
    label: string,
    signal: AbortSignal,
  ): Promise<T> {
    const deadline = this.now() + this.timeoutMs
    while (this.now() <= deadline) {
      signal.throwIfAborted()
      const result = await check()
      if (result !== false) return result
      await new Promise((resolve) => setTimeout(resolve, this.pollMs))
    }
    throw new Error(`${label} deadline exceeded`)
  }
}
