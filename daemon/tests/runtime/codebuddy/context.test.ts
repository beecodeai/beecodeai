import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ resolveExternalProduct: vi.fn() }))

vi.mock('../../../src/runtime/external-product', () => ({
  resolveExternalProduct: mocks.resolveExternalProduct,
}))

import {
  applyCodeBuddyIdentityEnvironment,
  pickCodeBuddyIdentityEnvironment,
  resolveCodeBuddyIdentity,
} from '../../../src/runtime/codebuddy/context'

describe('CodeBuddy identity context', () => {
  it('resolves the executable and identity from one computer login environment', async () => {
    const environment = {
      PATH: '/computer/bin',
      HOME: '/computer/home',
      CODEBUDDY_CONFIG_DIR: '/computer/codebuddy',
      CODEBUDDY_AUTH_TOKEN: 'login-token',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
      CODEBUDDY_INTERNET_ENVIROMENT: 'legacy-internal',
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'internal',
      ENV_PRODUCT_CLI_ACCOUNT_TYPE: 'personal',
      CODEBUDDY_API_KEY: 'provider-key',
      OPENAI_API_KEY: 'openai-key',
    }
    mocks.resolveExternalProduct
      .mockResolvedValueOnce({ executable: '/computer/bin/codebuddy', version: '2.143.0' })
      .mockResolvedValueOnce({ executable: '/computer/bin/node', version: '24.21.0' })

    const result = await resolveCodeBuddyIdentity({
      cwd: '/daemon',
      getEnvironment: vi.fn().mockResolvedValue(environment),
    })

    expect(mocks.resolveExternalProduct).toHaveBeenCalledWith('codebuddy', {
      cwd: '/daemon',
      resolvedEnv: expect.objectContaining({
        PATH: '/computer/bin',
        HOME: '/computer/home',
      }),
    })
    expect(result).toEqual({
      executable: '/computer/bin/codebuddy',
      nodeExecutable: '/computer/bin/node',
      environment: {
        PATH: '/computer/bin',
        HOME: '/computer/home',
        CODEBUDDY_CONFIG_DIR: '/computer/codebuddy',
        CODEBUDDY_AUTH_TOKEN: 'login-token',
        CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
        CODEBUDDY_INTERNET_ENVIROMENT: 'legacy-internal',
        CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'internal',
        ENV_PRODUCT_CLI_ACCOUNT_TYPE: 'personal',
      },
      identityEnvironment: {
        HOME: '/computer/home',
        CODEBUDDY_CONFIG_DIR: '/computer/codebuddy',
        CODEBUDDY_AUTH_TOKEN: 'login-token',
        CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
        CODEBUDDY_INTERNET_ENVIROMENT: 'legacy-internal',
        CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'internal',
        ENV_PRODUCT_CLI_ACCOUNT_TYPE: 'personal',
      },
    })
  })

  it('overrides or removes workdir identity fields while retaining unrelated environment', () => {
    expect(
      applyCodeBuddyIdentityEnvironment(
        {
          PATH: '/workdir/bin',
          HOME: '/wrong/home',
          CODEBUDDY_CONFIG_DIR: '/wrong/config',
          CODEBUDDY_AUTH_TOKEN: 'wrong-token',
          CODEBUDDY_INTERNET_ENVIRONMENT: 'ioa',
          CODEBUDDY_INTERNET_ENVIROMENT: 'legacy-ioa',
          CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'ioa',
          ENV_PRODUCT_CLI_ACCOUNT_TYPE: 'enterprise',
          TOOL_ENDPOINT: 'https://tool.example.test',
        },
        {
          HOME: '/computer/home',
          CODEBUDDY_CONFIG_DIR: '/computer/config',
          CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
          CODEBUDDY_INTERNET_ENVIROMENT: 'legacy-internal',
          CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'internal',
          ENV_PRODUCT_CLI_ACCOUNT_TYPE: 'personal',
        },
      ),
    ).toEqual({
      PATH: '/workdir/bin',
      HOME: '/computer/home',
      CODEBUDDY_CONFIG_DIR: '/computer/config',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
      CODEBUDDY_INTERNET_ENVIROMENT: 'legacy-internal',
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'internal',
      ENV_PRODUCT_CLI_ACCOUNT_TYPE: 'personal',
      TOOL_ENDPOINT: 'https://tool.example.test',
    })
  })

  it('selects only fields that can choose CodeBuddy account or product state', () => {
    expect(
      pickCodeBuddyIdentityEnvironment({
        PATH: '/bin',
        HOME: '/home/a',
        USERPROFILE: 'C:\\Users\\a',
        ACC_PRODUCT_CONFIG_PATH: '/product.json',
        CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
        CODEBUDDY_INTERNET_ENVIROMENT: 'legacy-internal',
        CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'internal',
        ENV_PRODUCT_CLI_ACCOUNT_TYPE: 'personal',
      }),
    ).toEqual({
      HOME: '/home/a',
      USERPROFILE: 'C:\\Users\\a',
      ACC_PRODUCT_CONFIG_PATH: '/product.json',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
      CODEBUDDY_INTERNET_ENVIROMENT: 'legacy-internal',
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'internal',
      ENV_PRODUCT_CLI_ACCOUNT_TYPE: 'personal',
    })
  })

  it('resolves a native install even when Node is unavailable', async () => {
    mocks.resolveExternalProduct
      .mockResolvedValueOnce({ executable: '/opt/codebuddy', version: '2.185.0' })
      .mockResolvedValueOnce(undefined)

    const result = await resolveCodeBuddyIdentity({
      cwd: '/daemon',
      getEnvironment: vi.fn().mockResolvedValue({ PATH: '/bin', HOME: '/home/user' }),
    })

    expect(result).toMatchObject({ executable: '/opt/codebuddy' })
    expect(result?.nodeExecutable).toBeUndefined()
  })
})
