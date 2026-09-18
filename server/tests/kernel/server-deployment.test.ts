import { describe, expect, it } from 'vitest'
import { buildDaemonInstallCommand } from '../../src/daemon-install-command.js'
import {
  deploymentDisplayTitle,
  injectWebTitle,
  readServerDeployment,
} from '../../src/server-deployment.js'

describe('server deployment', () => {
  it('reads only a non-empty trimmed deployment code', () => {
    expect(readServerDeployment(undefined)).toBeNull()
    expect(readServerDeployment('')).toBeNull()
    expect(readServerDeployment('  ')).toBeNull()
    expect(readServerDeployment(' v7 ')).toBe('v7')
  })

  it('maps deployment to a display title with the prod special-case', () => {
    expect(deploymentDisplayTitle(null)).toBe('艺爪编程')
    expect(deploymentDisplayTitle('prod')).toBe('艺爪编程')
    expect(deploymentDisplayTitle('v6')).toBe('艺爪编程V6')
    expect(deploymentDisplayTitle('v7')).toBe('艺爪编程V7')
  })

  it('injects the runtime title only when it changes', () => {
    const html = '<!doctype html><html><head><title>艺爪编程</title></head></html>'
    expect(injectWebTitle(html, '艺爪编程')).toBe(html)
    expect(injectWebTitle(html, '艺爪编程V7')).toBe(
      '<!doctype html><html><head><title>艺爪编程V7</title></head></html>',
    )
    // 没有 <title> 时原样返回，不制造半个标签
    expect(injectWebTitle('<html></html>', '艺爪编程V7')).toBe('<html></html>')
  })
})

describe('daemon install command', () => {
  const input = {
    serverUrl: 'http://server.tailnet.test:9630/',
    buildId: '20260918000000-0123456789ab',
    daemonInstallConfig: 'beecodeai_abc',
    deployment: 'v7',
  }

  it('requires both an artifact and a deployment code', () => {
    expect(buildDaemonInstallCommand({ ...input, buildId: null })).toBeNull()
    expect(buildDaemonInstallCommand({ ...input, deployment: null })).toBeNull()
  })

  it('builds posix and windows commands from the normalized server URL', () => {
    const command = buildDaemonInstallCommand(input)
    expect(command).not.toBeNull()
    expect(command?.posix).toBe(
      "curl -fsSL 'http://server.tailnet.test:9630/dl/20260918000000-0123456789ab/install.sh' -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh --server 'http://server.tailnet.test:9630' --build '20260918000000-0123456789ab' --config 'beecodeai_abc' --deployment 'v7'",
    )
    expect(command?.windows).toContain(
      'http://server.tailnet.test:9630/dl/20260918000000-0123456789ab/install.ps1',
    )
    expect(command?.windows).not.toContain('--deployment')
  })
})
