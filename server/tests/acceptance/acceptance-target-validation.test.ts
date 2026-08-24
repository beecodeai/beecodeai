import { describe, expect, it, vi } from 'vitest'
import type { AcceptanceTarget } from '../../src/acceptance-contract.js'
import { validateAcceptanceTargets } from '../../src/acceptance-target-validation.js'
import { RpcError } from '../../src/errors.js'

const targets: AcceptanceTarget[] = [
  {
    computerId: 7,
    runtimeType: 'claude',
    model: { kind: 'provider', providerId: 11 },
  },
  {
    computerId: 7,
    runtimeType: 'codebuddy',
    model: { kind: 'builtin', modelId: 'builtin-fast' },
  },
]

function dependencies() {
  return {
    lookup: {
      computer: vi.fn(async () => ({
        id: 7,
        daemonEndpoint: 'http://daemon.example',
        instanceId: 'instance-7',
        platform: 'linux',
        arch: 'x64',
        lastSeenAt: 9_950,
        deletedAt: null,
      })),
      providerExists: vi.fn(async () => true),
    },
    daemonClient: {
      health: vi.fn(async () => ({
        ok: true as const,
        computerId: 7,
        instanceId: 'instance-7',
        buildId: '20260824010000-abcdef123456',
      })),
      transient: vi.fn(async (_endpoint, action) => {
        if (action === 'runtime/runtimeInfo')
          return {
            items: [
              {
                type: 'claude',
                name: 'Claude',
                supportsBuiltinModels: false,
                included: true,
                deliveryLevel: 'required',
                execution: 'embedded',
                registered: true,
                availability: 'available',
                version: '1.2.3',
              },
              {
                type: 'codebuddy',
                name: 'CodeBuddy',
                supportsBuiltinModels: true,
                included: true,
                deliveryLevel: 'required',
                execution: 'embedded',
                registered: true,
                availability: 'available',
                version: '2.0.0',
              },
            ],
          }
        return {
          supported: true,
          loggedIn: true,
          account: null,
          items: [
            { value: 'builtin-fast', displayName: 'Fast', description: '' },
            { value: 'builtin-smart', displayName: 'Smart', description: '' },
          ],
          emptyMessage: '',
        }
      }),
    },
  }
}

describe('acceptance target validation', () => {
  it('validates live Runtime and model facts and freezes one Computer identity snapshot', async () => {
    const deps = dependencies()

    await expect(
      validateAcceptanceTargets({
        ...deps,
        targets,
        requestId: 'request-1',
        serverBuildId: '20260824010000-123456abcdef',
        now: () => 10_000,
      }),
    ).resolves.toEqual({
      targets,
      environment: {
        serverBuildId: '20260824010000-123456abcdef',
        computers: [
          {
            computerId: 7,
            instanceId: 'instance-7',
            buildId: '20260824010000-abcdef123456',
            platform: 'linux',
            arch: 'x64',
            runtimes: [
              { runtimeType: 'claude', version: '1.2.3' },
              { runtimeType: 'codebuddy', version: '2.0.0' },
            ],
          },
        ],
      },
    })
    expect(deps.lookup.computer).toHaveBeenCalledOnce()
    expect(deps.lookup.providerExists).toHaveBeenCalledWith(11)
    expect(deps.daemonClient.health).toHaveBeenCalledWith(
      'http://daemon.example',
      7,
      'instance-7',
      'request-1',
    )
    expect(deps.daemonClient.transient).toHaveBeenCalledTimes(2)
    expect(deps.daemonClient.transient).toHaveBeenNthCalledWith(
      1,
      'http://daemon.example',
      'runtime/runtimeInfo',
      {},
      expect.anything(),
      'request-1',
    )
    expect(deps.daemonClient.transient).toHaveBeenNthCalledWith(
      2,
      'http://daemon.example',
      'runtime/models',
      { runtimeType: 'codebuddy' },
      expect.anything(),
      'request-1',
    )
  })

  it('rejects a builtin model unless the Runtime reports supported, logged-in availability', async () => {
    const deps = dependencies()
    deps.daemonClient.transient.mockImplementation(async (_endpoint, action) => {
      if (action === 'runtime/runtimeInfo')
        return {
          items: [
            {
              type: 'codebuddy',
              name: 'CodeBuddy',
              supportsBuiltinModels: true,
              included: true,
              deliveryLevel: 'required',
              execution: 'embedded',
              registered: true,
              availability: 'available',
            },
          ],
        }
      return {
        supported: false,
        loggedIn: false,
        account: null,
        items: [{ value: 'builtin-fast', displayName: 'stale', description: '' }],
        emptyMessage: 'not available',
      }
    })

    const error = await validateAcceptanceTargets({
      ...deps,
      targets: [targets[1]!],
      requestId: 'request-2',
      now: () => 10_000,
    }).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(RpcError)
    expect(error).toMatchObject({
      code: 'BuiltinModelUnavailable',
      data: { computerId: 7, runtimeType: 'codebuddy', modelId: 'builtin-fast' },
    })
  })

  it.each([
    ['ComputerNotFound', null],
    [
      'ComputerDeleted',
      {
        id: 7,
        daemonEndpoint: 'http://daemon.example',
        instanceId: 'instance-7',
        platform: 'linux',
        arch: 'x64',
        lastSeenAt: 9_950,
        deletedAt: 9_990,
      },
    ],
    [
      'ComputerOffline',
      {
        id: 7,
        daemonEndpoint: 'http://daemon.example',
        instanceId: 'instance-7',
        platform: 'linux',
        arch: 'x64',
        lastSeenAt: -90_001,
        deletedAt: null,
      },
    ],
    [
      'ComputerRegistrationIncomplete',
      {
        id: 7,
        daemonEndpoint: 'http://daemon.example',
        instanceId: 'instance-7',
        platform: null,
        arch: 'x64',
        lastSeenAt: 9_950,
        deletedAt: null,
      },
    ],
  ])('rejects invalid Computer state as %s before calling Daemon', async (code, computer) => {
    const deps = dependencies()
    deps.lookup.computer.mockResolvedValue(computer)

    await expect(
      validateAcceptanceTargets({
        ...deps,
        targets: [targets[0]!],
        requestId: 'request-3',
        now: () => 10_000,
      }),
    ).rejects.toMatchObject({ code, data: { computerId: 7 } })
    expect(deps.daemonClient.health).not.toHaveBeenCalled()
    expect(deps.daemonClient.transient).not.toHaveBeenCalled()
  })

  it('rejects a changed Daemon identity and an unavailable Runtime without fallback', async () => {
    const changed = dependencies()
    changed.daemonClient.health.mockResolvedValue({
      ok: true,
      computerId: 7,
      instanceId: 'replacement-instance',
      buildId: '20260824010000-abcdef123456',
    })
    await expect(
      validateAcceptanceTargets({
        ...changed,
        targets: [targets[0]!],
        requestId: 'request-4',
        now: () => 10_000,
      }),
    ).rejects.toMatchObject({ code: 'DaemonIdentityChanged' })

    const unavailable = dependencies()
    unavailable.daemonClient.transient.mockResolvedValueOnce({
      items: [
        {
          type: 'claude',
          name: 'Claude',
          supportsBuiltinModels: false,
          included: true,
          deliveryLevel: 'required',
          execution: 'externalProduct',
          registered: true,
          availability: 'unavailable',
          unavailableReason: 'CLI is missing',
        },
      ],
    })
    await expect(
      validateAcceptanceTargets({
        ...unavailable,
        targets: [targets[0]!],
        requestId: 'request-5',
        now: () => 10_000,
      }),
    ).rejects.toMatchObject({
      code: 'RuntimeUnavailable',
      data: { computerId: 7, runtimeType: 'claude' },
    })
  })

  it('treats providers as global canonical configs and rejects a missing reference', async () => {
    const deps = dependencies()
    deps.lookup.providerExists.mockResolvedValue(false)

    await expect(
      validateAcceptanceTargets({
        ...deps,
        targets: [targets[0]!],
        requestId: 'request-6',
        now: () => 10_000,
      }),
    ).rejects.toMatchObject({ code: 'ModelProviderNotFound', data: { providerId: 11 } })
    expect(deps.lookup.providerExists).toHaveBeenCalledWith(11)
  })
})
