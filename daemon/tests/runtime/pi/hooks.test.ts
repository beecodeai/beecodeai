import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildImageReadGuardExtension,
  cleanupImageGuardExtension,
  type ImageGuardExtension,
} from '../../../src/runtime/pi/hooks'

describe('Pi image-read guard extension', () => {
  let guard: ImageGuardExtension | undefined

  afterEach(() => {
    if (guard) cleanupImageGuardExtension(guard)
    guard = undefined
  })

  it('enables the generated no-vision guard without injecting Worker environment keys', () => {
    guard = buildImageReadGuardExtension('deepseek-v4-pro')

    expect(guard).not.toHaveProperty('env')
    const extensionPath = guard.args[1]
    expect(extensionPath).toBeDefined()
    expect(readFileSync(extensionPath!, 'utf8')).not.toContain('BEECODEAI_')
  })
})
