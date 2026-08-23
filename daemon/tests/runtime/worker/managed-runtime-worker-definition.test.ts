import { describe, expect, it } from 'vitest'
import { MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest'
import {
  type ManagedRuntimeWorkerDefinition,
  managedRuntimeWorkerDefinitions,
} from '../../../src/runtime/worker/runtime-worker-definition'
import type { CreateRuntimeWorkerSessionOptions } from '../../../src/runtime/worker/runtime-worker-factory'

const buildOptions: CreateRuntimeWorkerSessionOptions = {
  registry: {} as never,
  scope: {} as never,
  serverUrl: 'https://server.example.test',
  sessionId: 586789,
  taskId: 1019,
  agentId: 529838,
  workdir: '/workdir',
  context: undefined,
  providerEnv: { OPENAI_API_KEY: 'key-a' },
  modelProviderId: 462068,
  runtimeSessionId: undefined,
  runtimeType: 'mimocode',
}

const definitionContext = {
  serverUrl: 'https://server.example.test',
  daemonUrl: 'http://127.0.0.1:3000',
  cliBinDir: '/cli-bin',
  wrappersDir: '/wrappers',
  workerInstanceId: 'worker-1',
  opencodeConfigDir: '/runtime-private/opencode',
  codexCatalogDir: '/runtime-private/codex',
}

describe('ManagedRuntimeWorkerDefinition registry', () => {
  it('provides exactly one host/Worker definition for every managed Runtime', () => {
    expect(Object.keys(managedRuntimeWorkerDefinitions).sort()).toEqual(
      [...MANAGED_RUNTIME_TYPES].sort(),
    )

    for (const runtimeType of MANAGED_RUNTIME_TYPES) {
      const definition: ManagedRuntimeWorkerDefinition =
        managedRuntimeWorkerDefinitions[runtimeType]
      expect(definition.runtimeType).toBe(runtimeType)
      expect(definition.buildStartConfig).toEqual(expect.any(Function))
      expect(definition.load).toEqual(expect.any(Function))
    }
  })

  it('keeps the OpenCode private config path out of MiMo start config', () => {
    const config = managedRuntimeWorkerDefinitions.mimocode.buildStartConfig(
      buildOptions,
      '/stores/session.sqlite',
      definitionContext,
    )

    expect(config).not.toHaveProperty('opencodeConfigDir')
  })
})
