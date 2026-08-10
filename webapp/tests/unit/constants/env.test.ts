import { describe, expect, it } from 'vitest'
import capacitorConfig from '../../../capacitor.config'
import { APP_ENV } from '../../../src/constants/env'

describe('V6 application environment', () => {
  it('uses the isolated V6 application identity', () => {
    expect(APP_ENV).toBe('v6')
    expect(capacitorConfig.appId).toBe('com.beecodeai.app.v6')
    expect(capacitorConfig.appName).toBe('艺爪编程V6')
  })
})
