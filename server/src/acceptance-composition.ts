import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { AcceptanceEngine } from './acceptance-engine.js'
import { AcceptanceFixtureService } from './acceptance-fixture-service.js'
import { AcceptanceProductClient } from './acceptance-product-client.js'
import { AcceptanceRepository } from './acceptance-repository.js'
import { AcceptanceRuntimeScenarioExecutor } from './acceptance-runtime-scenario-executor.js'
import { AcceptanceService } from './acceptance-service.js'
import type { AcceptanceTargetLookup } from './acceptance-target-validation.js'
import { validateAcceptanceTargets } from './acceptance-target-validation.js'
import type { DaemonClient } from './daemon-client.js'
import type { ServerOrm } from './db/database.js'
import { computers, modelProviders } from './db/schema.js'
import { RuntimeSuiteDriver } from './runtime-suite-driver.js'

const taskCleanupResponse = z.object({ status: z.enum(['cleaned', 'already-cleaned']) }).strict()

interface TaskCleanupDaemonClient {
  transient(
    endpoint: string,
    action: string,
    body: unknown,
    schema: typeof taskCleanupResponse,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<z.infer<typeof taskCleanupResponse>>
}

interface SessionStopDaemonClient {
  stop(
    endpoint: string,
    body: { sessionId: number; reason: string },
    requestId: string,
    signal?: AbortSignal,
  ): Promise<{ status: 'stopped' | 'already_stopped' }>
}

export function createAcceptanceTargetLookup(db: ServerOrm): AcceptanceTargetLookup {
  return {
    async computer(computerId) {
      const [computer] = await db
        .select({
          id: computers.id,
          daemonEndpoint: computers.daemonEndpoint,
          instanceId: computers.instanceId,
          platform: computers.platform,
          arch: computers.arch,
          lastSeenAt: computers.lastSeenAt,
          deletedAt: computers.deletedAt,
        })
        .from(computers)
        .where(eq(computers.id, computerId))
        .limit(1)
      return computer ?? null
    },
    async providerExists(providerId) {
      const [provider] = await db
        .select({ id: modelProviders.id })
        .from(modelProviders)
        .where(eq(modelProviders.id, providerId))
        .limit(1)
      return provider !== undefined
    },
  }
}

export function createAcceptanceTaskStorageCleaner(client: TaskCleanupDaemonClient) {
  return {
    cleanupTaskStorage(input: {
      endpoint: string
      taskId: number
      requestId: string
      signal?: AbortSignal
    }) {
      return client.transient(
        input.endpoint,
        'task/cleanup',
        { taskId: input.taskId },
        taskCleanupResponse,
        input.requestId,
        input.signal,
      )
    },
  }
}

export function createAcceptanceSessionStopper(client: SessionStopDaemonClient) {
  return {
    stopSession(input: {
      endpoint: string
      sessionId: number
      reason: 'close'
      requestId: string
      signal?: AbortSignal
    }) {
      return client.stop(
        input.endpoint,
        { sessionId: input.sessionId, reason: input.reason },
        input.requestId,
        input.signal,
      )
    },
  }
}

export function createAcceptanceControlPlane(input: {
  db: ServerOrm
  daemonClient: DaemonClient
  serverBuildId?: string
}): {
  engine: AcceptanceEngine
  service: AcceptanceService
  productClient: AcceptanceProductClient
} {
  const repository = new AcceptanceRepository(input.db)
  const fixtures = new AcceptanceFixtureService(
    input.db,
    createAcceptanceTaskStorageCleaner(input.daemonClient),
    createAcceptanceSessionStopper(input.daemonClient),
  )
  const productClient = new AcceptanceProductClient()
  const executor = new AcceptanceRuntimeScenarioExecutor(fixtures, productClient)
  const driver = new RuntimeSuiteDriver(repository, executor)
  const engine = new AcceptanceEngine(repository, driver)
  const lookup = createAcceptanceTargetLookup(input.db)
  const service = new AcceptanceService(repository, engine, (targets, requestId) =>
    validateAcceptanceTargets({
      targets,
      lookup,
      daemonClient: input.daemonClient,
      requestId,
      ...(input.serverBuildId ? { serverBuildId: input.serverBuildId } : {}),
    }),
  )
  return { engine, service, productClient }
}
