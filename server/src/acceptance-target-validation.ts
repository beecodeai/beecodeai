import type { z } from 'zod'
import {
  type AcceptanceEnvironment,
  AcceptanceEnvironmentSchema,
  type AcceptanceTarget,
} from './acceptance-contract.js'
import { deriveComputerReachability } from './computer-reachability.js'
import type { DaemonClient } from './daemon-client.js'
import { RpcError } from './errors.js'
import { runtimeInfoResponse, runtimeListModelsResponse } from './transient-schemas.js'

interface ComputerRegistration {
  id: number
  daemonEndpoint: string | null
  instanceId: string | null
  platform: string | null
  arch: string | null
  lastSeenAt: number | null
  deletedAt: number | null
}

export interface AcceptanceTargetLookup {
  computer(computerId: number): Promise<ComputerRegistration | null>
  providerExists(providerId: number): Promise<boolean>
}

type AcceptanceDaemonClient = Pick<DaemonClient, 'health'> & {
  transient(
    endpoint: string,
    action: string,
    body: unknown,
    schema: z.ZodType,
    requestId: string,
  ): Promise<unknown>
}

export type AcceptanceTargetValidationErrorCode =
  | 'ComputerNotFound'
  | 'ComputerDeleted'
  | 'ComputerOffline'
  | 'ComputerRegistrationIncomplete'
  | 'DaemonIdentityChanged'
  | 'RuntimeUnavailable'
  | 'ModelProviderNotFound'
  | 'BuiltinModelUnavailable'

export class AcceptanceTargetValidationError extends RpcError {
  constructor(
    public readonly code: AcceptanceTargetValidationErrorCode,
    message: string,
    public readonly data: Record<string, unknown>,
  ) {
    super(code, message, data)
  }
}

interface ValidationInput {
  targets: AcceptanceTarget[]
  lookup: AcceptanceTargetLookup
  daemonClient: AcceptanceDaemonClient
  requestId: string
  serverBuildId?: string
  now?: () => number
}

interface ValidatedComputer {
  endpoint: string
  runtimeInfo: z.infer<typeof runtimeInfoResponse>
  environment: AcceptanceEnvironment['computers'][number]
}

function invalid(
  code: AcceptanceTargetValidationErrorCode,
  message: string,
  data: Record<string, unknown>,
): never {
  throw new AcceptanceTargetValidationError(code, message, data)
}

async function validateComputer(
  input: ValidationInput,
  computerId: number,
): Promise<ValidatedComputer> {
  const computer = await input.lookup.computer(computerId)
  if (!computer) invalid('ComputerNotFound', 'Acceptance Computer does not exist', { computerId })
  if (computer.deletedAt !== null)
    invalid('ComputerDeleted', 'Acceptance Computer is deleted', { computerId })
  if (deriveComputerReachability(computer.lastSeenAt, (input.now ?? Date.now)()) !== 'online')
    invalid('ComputerOffline', 'Acceptance Computer is offline', { computerId })
  if (!computer.daemonEndpoint || !computer.instanceId || !computer.platform || !computer.arch)
    invalid('ComputerRegistrationIncomplete', 'Acceptance Computer registration is incomplete', {
      computerId,
    })

  const health = await input.daemonClient.health(
    computer.daemonEndpoint,
    computerId,
    computer.instanceId,
    input.requestId,
  )
  if (health.computerId !== computerId || health.instanceId !== computer.instanceId)
    invalid('DaemonIdentityChanged', 'Daemon identity changed during target validation', {
      computerId,
    })
  const runtimeInfo = runtimeInfoResponse.parse(
    await input.daemonClient.transient(
      computer.daemonEndpoint,
      'runtime/runtimeInfo',
      {},
      runtimeInfoResponse,
      input.requestId,
    ),
  )
  return {
    endpoint: computer.daemonEndpoint,
    runtimeInfo,
    environment: {
      computerId,
      instanceId: computer.instanceId,
      buildId: health.buildId ?? null,
      platform: computer.platform,
      arch: computer.arch,
      runtimes: [],
    },
  }
}

export async function validateAcceptanceTargets(input: ValidationInput): Promise<{
  targets: AcceptanceTarget[]
  environment: AcceptanceEnvironment
}> {
  const computers = new Map<number, ValidatedComputer>()
  const providers = new Map<number, boolean>()
  const builtinModels = new Map<string, z.infer<typeof runtimeListModelsResponse>>()

  for (const target of input.targets) {
    let computer = computers.get(target.computerId)
    if (!computer) {
      computer = await validateComputer(input, target.computerId)
      computers.set(target.computerId, computer)
    }
    const runtime = computer.runtimeInfo.items.find((item) => item.type === target.runtimeType)
    if (runtime?.availability !== 'available')
      invalid('RuntimeUnavailable', 'Acceptance Runtime is unavailable', {
        computerId: target.computerId,
        runtimeType: target.runtimeType,
      })
    if (!computer.environment.runtimes.some((item) => item.runtimeType === target.runtimeType))
      computer.environment.runtimes.push({
        runtimeType: target.runtimeType,
        version: runtime.version ?? null,
      })

    if (target.model.kind === 'provider') {
      // Model providers are canonical global env configurations. Runtime compatibility is a
      // separate live Daemon fact; existing Agent rows do not define provider ownership.
      let exists = providers.get(target.model.providerId)
      if (exists === undefined) {
        exists = await input.lookup.providerExists(target.model.providerId)
        providers.set(target.model.providerId, exists)
      }
      if (!exists)
        invalid('ModelProviderNotFound', 'Acceptance model provider does not exist', {
          providerId: target.model.providerId,
        })
      continue
    }

    const modelId = target.model.modelId
    const modelsKey = `${target.computerId}:${target.runtimeType}`
    let models = builtinModels.get(modelsKey)
    if (!models) {
      models = runtimeListModelsResponse.parse(
        await input.daemonClient.transient(
          computer.endpoint,
          'runtime/models',
          { runtimeType: target.runtimeType },
          runtimeListModelsResponse,
          input.requestId,
        ),
      )
      builtinModels.set(modelsKey, models)
    }
    if (
      !models.supported ||
      !models.loggedIn ||
      !models.items.some((item) => item.value === modelId)
    )
      invalid('BuiltinModelUnavailable', 'Acceptance builtin model is unavailable', {
        computerId: target.computerId,
        runtimeType: target.runtimeType,
        modelId,
      })
  }

  return {
    targets: input.targets,
    environment: AcceptanceEnvironmentSchema.parse({
      serverBuildId: input.serverBuildId ?? null,
      computers: [...computers.values()].map((computer) => computer.environment),
    }),
  }
}
