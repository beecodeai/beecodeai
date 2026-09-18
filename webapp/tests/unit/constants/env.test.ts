import { describe, expect, it } from 'vitest'
import capacitorConfig from '../../../capacitor.config'
import { APP_ENV } from '../../../src/constants/env'

describe('application environment', () => {
  it('defaults to dev when no deployment is injected', () => {
    expect(APP_ENV).toBe('dev')
    expect(capacitorConfig.appId).toBe('com.beecodeai.app.dev')
    expect(capacitorConfig.appName).toBe('艺爪编程DEV')
  })
})
