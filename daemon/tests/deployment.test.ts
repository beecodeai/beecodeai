import { homedir } from 'node:os'
import { describe, expect, it } from 'vitest'
import {
  DEPLOY_ENV,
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
const realBin = (deployment: string) => getDeploymentExecutable(deployment, homedir())

describe('deployment accessor', () => {
  it('derives the deployment from the per-deployment binary path', () => {
    expect(deploymentFromExecutable(bin('v6'), HOME)).toBe('v6')
    expect(deploymentFromExecutable(bin('v6-test1'), HOME)).toBe('v6-test1')
    expect(deploymentFromExecutable(`${HOME}/.beecodeai/bin/beecodeai`, HOME)).toBe('prod')
  })

  it('returns undefined for legacy or unrelated paths', () => {
    expect(deploymentFromExecutable('/usr/local/bin/beecodeai', HOME)).toBeUndefined()
    // 缺少 bin/ 层的不是部署二进制
    expect(deploymentFromExecutable(`${HOME}/.beecodeai-v6/beecodeai`, HOME)).toBeUndefined()
    // 不在本用户 HOME 下的 .beecodeai-* 不算
    expect(deploymentFromExecutable('/Users/bob/.beecodeai-v6/bin/beecodeai', HOME)).toBeUndefined()
    expect(deploymentFromExecutable('/usr/local/bin/node', HOME)).toBeUndefined()
  })

  it('prefers the binary path, then BEECODEAI_ENV, then the compiled default', () => {
    expect(getDeployment({ BEECODEAI_ENV: 'other' }, realBin('v6'))).toBe('v6')
    expect(getDeployment({ BEECODEAI_ENV: 'v6-test1' }, '/usr/local/bin/beecodeai')).toBe(
      'v6-test1',
    )
    expect(getDeployment({}, '/usr/local/bin/beecodeai')).toBe(DEPLOY_ENV)
  })

  it('rejects malformed and reserved deployment codes', () => {
    expect(validateDeploymentCode('v6-test1')).toBe('v6-test1')
    for (const bad of ['', 'V6', '-x', 'a'.repeat(33), 'dev', 'acceptance', 'prod']) {
      expect(() => validateDeploymentCode(bad)).toThrow()
    }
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
