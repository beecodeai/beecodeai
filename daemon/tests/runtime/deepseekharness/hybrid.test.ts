import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const external = vi.hoisted(() => ({ resolveExternalProduct: vi.fn() }))
vi.mock('../../../src/runtime/external-product', () => ({
  resolveExternalProduct: external.resolveExternalProduct,
}))

import { resolveDeepSeekHarnessProduct } from '../../../src/runtime/deepseekharness/version'

function macFixture(version = '0.2.1-rc.3'): string {
  const appDir = mkdtempSync(join(tmpdir(), 'dsh-hybrid-'))
  mkdirSync(join(appDir, 'Contents', 'Resources', 'runtime', 'primary-runtime'), {
    recursive: true,
  })
  mkdirSync(join(appDir, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(join(appDir, 'Contents', 'Resources', 'app.asar'), '')
  writeFileSync(join(appDir, 'Contents', 'MacOS', 'DeepSeek Harness'), '')
  writeFileSync(
    join(appDir, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'runtime.json'),
    JSON.stringify({ desktopVersion: version, platform: 'darwin', arch: 'arm64' }),
  )
  return appDir
}

beforeEach(() => external.resolveExternalProduct.mockReset())

describe('macOS hybrid fallback', () => {
  it('keeps the desktop runtime when npm discovery throws', async () => {
    const appDir = macFixture()
    external.resolveExternalProduct.mockImplementation(async (command: string) => {
      if (command === 'dsh') throw new Error('login shell failed')
      return undefined
    })
    try {
      const product = await resolveDeepSeekHarnessProduct({
        platform: 'darwin',
        applicationDirs: [appDir],
      })
      expect(product).toMatchObject({ kind: 'desktop', version: '0.2.1-rc.3' })
    } finally {
      rmSync(appDir, { recursive: true, force: true })
    }
  })

  it('keeps the desktop runtime when npm dsh is below the 0.2.0 floor', async () => {
    const appDir = macFixture()
    external.resolveExternalProduct.mockImplementation(async (command: string) => {
      if (command === 'dsh') return { executable: '/usr/local/bin/dsh', version: '0.1.5' }
      return { executable: '/usr/local/bin/node', version: 'v24.21.0' }
    })
    try {
      const product = await resolveDeepSeekHarnessProduct({
        platform: 'darwin',
        applicationDirs: [appDir],
      })
      expect(product).toMatchObject({ kind: 'desktop', version: '0.2.1-rc.3' })
    } finally {
      rmSync(appDir, { recursive: true, force: true })
    }
  })

  it('throws the npm error when there is no desktop fallback', async () => {
    external.resolveExternalProduct.mockResolvedValue(undefined)
    await expect(
      resolveDeepSeekHarnessProduct({ platform: 'darwin', applicationDirs: ['/nonexistent'] }),
    ).resolves.toBeUndefined()
    external.resolveExternalProduct.mockImplementation(async (command: string) => {
      if (command === 'dsh') return { executable: '/usr/local/bin/dsh', version: '0.1.5' }
      return { executable: '/usr/local/bin/node', version: 'v24.21.0' }
    })
    await expect(
      resolveDeepSeekHarnessProduct({ platform: 'darwin', applicationDirs: ['/nonexistent'] }),
    ).rejects.toThrow('0.2.0')
  })
})
