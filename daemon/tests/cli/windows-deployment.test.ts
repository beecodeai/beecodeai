import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { deploymentFromInstallRoot, windowsDeployment } from '../../src/cli/daemon-platform-windows'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function installDir(name: string, marker?: string): string {
  const base = mkdtempSync(join(tmpdir(), 'beecodeai-windeploy-'))
  temporaryDirectories.push(base)
  const directory = join(base, name)
  mkdirSync(directory)
  if (marker !== undefined) writeFileSync(join(directory, 'deployment'), marker)
  return directory
}

describe('windowsDeployment', () => {
  it('prefers explicit BEECODEAI_ENV over marker and dir name', () => {
    expect(windowsDeployment({ BEECODEAI_ENV: ' V7 ' }, installDir('BeeCodeAI-v6', 'v6'))).toBe(
      'v7',
    )
  })

  it('falls back to the deployment marker when env is absent', () => {
    expect(windowsDeployment({}, installDir('BeeCodeAI-v6', 'v6\n'))).toBe('v6')
  })

  it('falls back to the install dir name when env and marker are absent', () => {
    expect(windowsDeployment({}, installDir('BeeCodeAI-v6'))).toBe('v6')
  })

  it('rejects a marker that disagrees with the install dir name', () => {
    expect(() => windowsDeployment({}, installDir('BeeCodeAI-v6', 'v7'))).toThrow(/不一致/)
  })

  it('does not scan when the exe is outside an install dir', () => {
    expect(() => windowsDeployment({}, installDir('somewhere'))).toThrow(/需要部署代号/)
  })

  it('validates an explicitly provided env', () => {
    expect(() =>
      windowsDeployment({ BEECODEAI_ENV: 'Bad Code' }, installDir('BeeCodeAI-v6')),
    ).toThrow()
  })

  it('rejects an invalid marker value', () => {
    expect(() => windowsDeployment({}, installDir('BeeCodeAI-v6', 'Bad Code'))).toThrow()
  })
})

describe('deploymentFromInstallRoot', () => {
  it('parses BeeCodeAI-<code>', () => {
    expect(deploymentFromInstallRoot(join(tmpdir(), 'BeeCodeAI-v6'))).toBe('v6')
  })

  it('returns null for non install dir names', () => {
    expect(deploymentFromInstallRoot(join(tmpdir(), 'BeeCodeAI'))).toBeNull()
    expect(deploymentFromInstallRoot(join(tmpdir(), 'other'))).toBeNull()
  })
})
