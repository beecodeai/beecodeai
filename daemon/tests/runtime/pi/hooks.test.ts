import { describe, expect, it } from 'vitest'
import {
  buildImageReadGuardExtension,
  IMAGE_READ_GUARD_EXTENSION_FILENAME,
  isNoVisionModel,
  writeImageReadGuardExtension,
} from '../../../src/runtime/pi/hooks'

describe('Pi image-read guard extension', () => {
  it('reports vision-capable models as guarded-free', () => {
    expect(isNoVisionModel('claude-opus-4-8')).toBe(false)
    expect(buildImageReadGuardExtension('claude-opus-4-8')).toBeUndefined()
  })

  it('flags no-vision models', () => {
    expect(isNoVisionModel('deepseek-v4-pro')).toBe(true)
    expect(isNoVisionModel('MiMo-v2.5-Pro-Preview')).toBe(true)
  })

  it('generates a pi extension file that blocks image reads', () => {
    const source = buildImageReadGuardExtension('deepseek-v4-pro')
    expect(source).toBeDefined()
    expect(source).toContain("pi.on('tool_call'")
    expect(source).toContain("event.toolName !== 'read'")
    expect(source).toContain('does not support visual understanding')
    // 守卫按扩展名判定，大小写不敏感
    expect(source).toContain('toLowerCase()')
  })

  it('writes the guard file into the pi agent dir and returns the extension args', async () => {
    const { mkdtempSync, readFileSync, rmSync, existsSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'pi-guard-'))
    try {
      const { extensionArgs } = writeImageReadGuardExtension(dir, 'deepseek-v4-pro')
      const guardPath = join(dir, IMAGE_READ_GUARD_EXTENSION_FILENAME)
      expect(extensionArgs).toEqual(['--extension', guardPath])
      expect(readFileSync(guardPath, 'utf8')).toContain("pi.on('tool_call'")

      const vision = writeImageReadGuardExtension(dir, 'claude-opus-4-8')
      expect(vision.extensionArgs).toEqual([])
      expect(existsSync(join(dir, 'no-other-file'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
