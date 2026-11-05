import { describe, expect, it } from 'vitest'
import {
  deploymentFromExecutable,
  getDeployment,
  getDeploymentDir,
  getDeploymentExecutable,
  linuxServiceName,
  macosServiceLabel,
  validateDeploymentCode,
} from '../src/env-config'

const HOME = '/Users/alice'
const bin = (deployment: string) => `${HOME}/.beecodeai-${deployment}/bin/beecodeai`

describe('deployment accessor', () => {
  it('derives the deployment from the per-deployment binary path suffix', () => {
    expect(deploymentFromExecutable(bin('v6'))).toBe('v6')
    expect(deploymentFromExecutable(bin('v6-test1'))).toBe('v6-test1')
  })

  it('matches cross-user/sudo paths without requiring the current homedir', () => {
    expect(deploymentFromExecutable('/Users/bob/.beecodeai-v6/bin/beecodeai')).toBe('v6')
    expect(deploymentFromExecutable('/home/other/.beecodeai-other/bin/beecodeai')).toBe('other')
  })

  it('rejects legacy, unrelated and invalid-code paths', () => {
    expect(deploymentFromExecutable('/usr/local/bin/beecodeai')).toBeUndefined()
    // 缺少 bin/ 层
    expect(deploymentFromExecutable(`${HOME}/.beecodeai-v6/beecodeai`)).toBeUndefined()
    // 代号不合法（大写 / 空）
    expect(deploymentFromExecutable(`${HOME}/.beecodeai-V6/bin/beecodeai`)).toBeUndefined()
    expect(deploymentFromExecutable(`${HOME}/.beecodeai-/bin/beecodeai`)).toBeUndefined()
    expect(deploymentFromExecutable('/usr/local/bin/node')).toBeUndefined()
  })

  it('resolves the current deployment from the per-deployment binary path', () => {
    expect(getDeployment(bin('v6-test1'))).toBe('v6-test1')
    expect(() => getDeployment('/usr/local/bin/beecodeai')).toThrow(/无法从当前可执行文件识别部署/)
  })

  it('rejects malformed and reserved deployment codes', () => {
    expect(validateDeploymentCode('v6-test1')).toBe('v6-test1')
    for (const bad of ['', 'V6', '-x', 'a'.repeat(33), 'dev']) {
      expect(() => validateDeploymentCode(bad)).toThrow()
    }
    // prod / acceptance 都不是保留字，按普通代号处理。
    expect(validateDeploymentCode('prod')).toBe('prod')
    expect(validateDeploymentCode('acceptance')).toBe('acceptance')
  })

  it('derives deployment dir, binary path and service names consistently', () => {
    expect(getDeploymentDir('v6', HOME)).toBe(`${HOME}/.beecodeai-v6`)
    expect(getDeploymentExecutable('v6-test1', HOME)).toBe(
      `${HOME}/.beecodeai-v6-test1/bin/beecodeai`,
    )
    expect(linuxServiceName('v6')).toBe('beecodeai-daemon-v6')
    expect(linuxServiceName('v6-test1')).toBe('beecodeai-daemon-v6-test1')
    expect(macosServiceLabel('v6')).toBe('com.beecodeai.daemon.v6')
    expect(macosServiceLabel('v6-test1')).toBe('com.beecodeai.daemon.v6-test1')
  })
})
