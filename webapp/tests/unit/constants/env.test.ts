import { afterEach, describe, expect, it, vi } from 'vitest'
import capacitorConfig from '../../../capacitor.config'
import { APP_ENV, deploymentDisplayName } from '../../../src/constants/env'

describe('application environment', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('defaults to dev when no deployment is injected', () => {
    expect(APP_ENV).toBe('dev')
    expect(capacitorConfig.appId).toBe('com.beecodeai.app.dev')
    expect(capacitorConfig.appName).toBe('艺爪编程开发版')
  })

  it('keeps the code suffix for non-prod deployments', () => {
    expect(deploymentDisplayName('v6')).toBe('艺爪编程V6')
    expect(deploymentDisplayName('v7')).toBe('艺爪编程V7')
  })

  it('drops the suffix only for prod', () => {
    expect(deploymentDisplayName('prod')).toBe('艺爪编程')
  })

  it('falls back to the plain product name when the deployment is unknown', () => {
    expect(deploymentDisplayName(null)).toBe('艺爪编程')
  })

  it('packages prod with the fixed enterprise name', async () => {
    vi.resetModules()
    vi.stubEnv('BEECODEAI_APP_ENV', 'prod')
    const config = (await import('../../../capacitor.config')).default
    expect(config.appId).toBe('com.beecodeai.app.prod')
    expect(config.appName).toBe('艺爪编程')
  })
})
