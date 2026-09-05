import { describe, expect, it } from 'vitest'
import { buildDeepSeekHarnessSpawnOptions } from '../../../src/runtime/deepseekharness/client-connection'

describe('DeepSeek Harness ACP spawn contract', () => {
  it('keeps the key out of argv and disables telemetry in the child environment', () => {
    const secret = 'secret-canary'
    const result = buildDeepSeekHarnessSpawnOptions({
      env: { HOME: '/home/user', PATH: '/usr/bin' },
      workdir: '/workspace',
      executable: '/usr/bin/dsh',
      nodeExecutable: '/usr/bin/node',
      patchPath: '/private/launch.yml',
      apiKey: secret,
    })

    expect(result.args).toEqual(['--profile', 'acp', '--patch', '/private/launch.yml'])
    expect(result.executable).toBe('/usr/bin/dsh')
    expect(result.args.join(' ')).not.toContain(secret)
    expect(result.cwd).toBe('/workspace')
    expect(result.env).toEqual({
      HOME: '/home/user',
      PATH: '/usr/bin',
      DSH_BEECODEAI_API_KEY: secret,
      DSH_TELEMETRY_DISABLED: '1',
    })
    expect(result.env).not.toHaveProperty('DSH_HOME')
  })

  it.each(['dsh.cmd', 'dsh.BAT'])(
    'runs the Windows npm shim through its real Node CLI for %s',
    (shim) => {
      const result = buildDeepSeekHarnessSpawnOptions({
        env: { PATH: 'C:\\Program Files\\nodejs' },
        workdir: 'C:\\workspace',
        executable: `C:\\Users\\tester\\AppData\\Roaming\\npm\\${shim}`,
        nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
        patchPath: 'C:\\private\\launch.yml',
        apiKey: 'secret-canary',
      })

      expect(result.executable).toBe('C:\\Program Files\\nodejs\\node.exe')
      expect(result.args).toEqual([
        'C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js',
        '--profile',
        'acp',
        '--patch',
        'C:\\private\\launch.yml',
      ])
      expect(result.args.join(' ')).not.toContain('secret-canary')
    },
  )
})
