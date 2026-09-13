import { describe, expect, it } from 'vitest'
import {
  buildLaunchDaemonEnvironment,
  ensureMacOSCodeSignature,
  generateLaunchDaemonPlist,
} from '../../src/cli/launch-daemon'

describe('generateLaunchDaemonPlist', () => {
  it('generates a system LaunchDaemon that drops privileges to the install user', () => {
    const plist = generateLaunchDaemonPlist({
      label: 'com.beecodeai.daemon.v6',
      cwd: '/Users/test user/daemon',
      home: '/Users/test user',
      executablePath: '/Users/test user/bin/beecodeai',
      user: 'test',
      group: 'staff',
      stdoutPath: '/Users/test user/Library/Logs/beecodeai-v6.out.log',
      stderrPath: '/Users/test user/Library/Logs/beecodeai-v6.err.log',
      environment: { BEECODEAI_ENV: 'v6', HOME: '/Users/test user' },
    })

    expect(plist).toContain('<key>Label</key>\n\t<string>com.beecodeai.daemon.v6</string>')
    expect(plist).toContain('<key>ProgramArguments</key>')
    expect(plist).toContain(
      '<string>/Users/test user/bin/beecodeai</string>\n\t\t<string>daemon</string>\n\t\t<string>run</string>',
    )
    expect(plist).toContain(
      '<key>WorkingDirectory</key>\n\t<string>/Users/test user/daemon</string>',
    )
    expect(plist).toContain('<key>RunAtLoad</key>\n\t<true/>')
    expect(plist).toContain('<key>KeepAlive</key>\n\t<true/>')
    expect(plist).toContain('<key>UserName</key>\n\t<string>test</string>')
    expect(plist).toContain('<key>GroupName</key>\n\t<string>staff</string>')
    expect(plist).not.toContain('ProcessType')
    expect(plist).toContain('<key>BEECODEAI_ENV</key>\n\t\t\t<string>v6</string>')
  })

  it('escapes XML values and rejects control characters', () => {
    expect(() =>
      generateLaunchDaemonPlist({
        label: 'com.example.&',
        cwd: '/Users/a<b',
        home: '/Users/a',
        executablePath: '/Users/a/beecodeai',
        user: 'a',
        group: 'staff',
        stdoutPath: '/Users/a/out',
        stderrPath: '/Users/a/err',
        environment: { VALUE: 'a<&"' },
      }),
    ).not.toThrow()
    expect(() =>
      generateLaunchDaemonPlist({
        label: 'com.example',
        cwd: '/Users/a\n/b',
        home: '/Users/a',
        executablePath: '/Users/a/beecodeai',
        user: 'a',
        group: 'staff',
        stdoutPath: '/Users/a/out',
        stderrPath: '/Users/a/err',
        environment: {},
      }),
    ).toThrow(/control characters/)
  })
})

describe('buildLaunchDaemonEnvironment', () => {
  it('provides the complete non-login identity environment', () => {
    expect(
      buildLaunchDaemonEnvironment({}, '/Users/test', 'v6', {
        user: 'test',
        shell: '/bin/zsh',
      }),
    ).toMatchObject({
      BUN_FEATURE_FLAG_NO_ORPHANS: '1',
      HOME: '/Users/test',
      USER: 'test',
      LOGNAME: 'test',
      SHELL: '/bin/zsh',
    })
  })

  it('preserves an explicit managed data root for the service process', () => {
    expect(
      buildLaunchDaemonEnvironment(
        { BEECODEAI_DIR: '/Users/test/.beecodeai-520-acceptance/data' },
        '/Users/test',
        'v6',
        { user: 'test', shell: '/bin/zsh' },
      ),
    ).toMatchObject({
      BEECODEAI_ENV: 'v6',
      BEECODEAI_DIR: '/Users/test/.beecodeai-520-acceptance/data',
      HOME: '/Users/test',
    })
  })

  it('does not invent a managed data root for the default installation', () => {
    expect(
      buildLaunchDaemonEnvironment({}, '/Users/test', 'v6', {
        user: 'test',
        shell: '/bin/zsh',
      }),
    ).not.toHaveProperty('BEECODEAI_DIR')
  })
})

describe('macOS code signature installation boundary', () => {
  it('keeps an already valid signature without rewriting the executable', () => {
    const calls: string[][] = []
    ensureMacOSCodeSignature('/Applications/beecodeai', (args) => {
      calls.push(args)
      return ''
    })

    expect(calls).toEqual([['--verify', '--verbose=2', '/Applications/beecodeai']])
  })

  it('ad-hoc signs an unsigned cross-built executable and verifies the final artifact', () => {
    const calls: string[][] = []
    ensureMacOSCodeSignature('/Applications/beecodeai', (args) => {
      calls.push(args)
      if (calls.length === 1) throw new Error('invalid signature')
      return ''
    })

    expect(calls).toEqual([
      ['--verify', '--verbose=2', '/Applications/beecodeai'],
      ['--force', '--sign', '-', '/Applications/beecodeai'],
      ['--verify', '--verbose=2', '/Applications/beecodeai'],
    ])
  })
})
