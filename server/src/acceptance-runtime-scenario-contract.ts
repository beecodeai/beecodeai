import type { AcceptanceFixtureService } from './acceptance-fixture-service.js'
import type { AcceptanceProductClient } from './acceptance-product-client.js'

export type AcceptanceScenarioProductClient = Pick<
  AcceptanceProductClient,
  | 'comment'
  | 'interrupt'
  | 'close'
  | 'taskEvents'
  | 'sessionStatus'
  | 'readWorkfile'
  | 'subscribeSession'
>

export type AcceptanceScenarioFixtureLifecycle = Pick<
  AcceptanceFixtureService,
  'createCaseFixture' | 'recordWorkfile' | 'cleanupFixture' | 'cleanupRun'
>

export interface AcceptanceScenarioExecutorOptions {
  now?: () => number
  requestId?: () => string
  timeoutMs?: number
  pollMs?: number
}

export interface AcceptanceScenarioSubscriptionOptions {
  now(): number
  timeoutMs: number
  pollMs: number
}
