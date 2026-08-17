import { describe, expect, it } from 'vitest'
import {
  ensureMacOSCodeSignature,
  generateLaunchAgentPlist,
  startLaunchAgent,
  stopLaunchAgent,
} from '../../src/cli/launch-agent'

describe('generateLaunchAgentPlist', () => {
  it('generates a per-user LaunchAgent with the compiled executable and isolated environment', () => {
    const plist = generateLaunchAgentPlist({
      label: 'com.beecodeai.daemon.v6',
      cwd: '/Users/test user/daemon',
      home: '/Users/test user',
      executablePath: '/Users/test user/bin/beecodeai',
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
    expect(plist).toContain('<key>BEECODEAI_ENV</key>\n\t\t\t<string>v6</string>')
  })

  it('escapes XML values and rejects control characters', () => {
    expect(() =>
      generateLaunchAgentPlist({
        label: 'com.example.&',
        cwd: '/Users/a<b',
        home: '/Users/a',
        executablePath: '/Users/a/beecodeai',
        stdoutPath: '/Users/a/out',
        stderrPath: '/Users/a/err',
        environment: { VALUE: 'a<&"' },
      }),
    ).not.toThrow()
    expect(() =>
      generateLaunchAgentPlist({
        label: 'com.example',
        cwd: '/Users/a\n/b',
        home: '/Users/a',
        executablePath: '/Users/a/beecodeai',
        stdoutPath: '/Users/a/out',
        stderrPath: '/Users/a/err',
        environment: {},
      }),
    ).toThrow(/control characters/)
  })
})

import { bootstrapLaunchAgent } from '../../src/cli/launch-agent'

describe('bootstrapLaunchAgent', () => {
  it('replaces an already loaded label before bootstrapping the current plist', () => {
    const calls: string[][] = []
    bootstrapLaunchAgent(
      (args) => {
        calls.push(args)
        return ''
      },
      'gui/501',
      '/Users/test/Library/LaunchAgents/com.beecodeai.daemon.v6.plist',
    )

    expect(calls).toEqual([
      ['bootout', 'gui/501', '/Users/test/Library/LaunchAgents/com.beecodeai.daemon.v6.plist'],
      ['bootstrap', 'gui/501', '/Users/test/Library/LaunchAgents/com.beecodeai.daemon.v6.plist'],
    ])
  })

  it('continues bootstrap when no prior service is loaded', () => {
    const calls: string[][] = []
    bootstrapLaunchAgent(
      (args) => {
        calls.push(args)
        if (args[0] === 'bootout') throw new Error('not loaded')
        return ''
      },
      'gui/501',
      '/Users/test/service.plist',
    )

    expect(calls.at(-1)).toEqual(['bootstrap', 'gui/501', '/Users/test/service.plist'])
  })
})

import { buildLaunchAgentEnvironment } from '../../src/cli/launch-agent'

describe('buildLaunchAgentEnvironment', () => {
  it('enables Bun orphan cleanup for LaunchAgent process trees', () => {
    expect(buildLaunchAgentEnvironment({}, '/Users/test', 'v6')).toMatchObject({
      BUN_FEATURE_FLAG_NO_ORPHANS: '1',
    })
  })

  it('preserves an explicit managed data root for the service process', () => {
    expect(
      buildLaunchAgentEnvironment(
        { BEECODEAI_DIR: '/Users/test/.beecodeai-520-acceptance/data' },
        '/Users/test',
        'v6',
      ),
    ).toMatchObject({
      BEECODEAI_ENV: 'v6',
      BEECODEAI_DIR: '/Users/test/.beecodeai-520-acceptance/data',
      HOME: '/Users/test',
    })
  })

  it('does not invent a managed data root for the default installation', () => {
    expect(buildLaunchAgentEnvironment({}, '/Users/test', 'v6')).not.toHaveProperty('BEECODEAI_DIR')
  })
})

describe('LaunchAgent start and stop lifecycle', () => {
  it('boots out the plist so KeepAlive does not restart a stopped daemon', () => {
    const calls: string[][] = []
    stopLaunchAgent(
      (args) => {
        calls.push(args)
        return ''
      },
      'gui/501',
      '/Users/test/service.plist',
    )

    expect(calls).toEqual([['bootout', 'gui/501', '/Users/test/service.plist']])
  })

  it('kickstarts an already loaded daemon', () => {
    const calls: string[][] = []
    startLaunchAgent(
      (args) => {
        calls.push(args)
        return ''
      },
      'gui/501',
      'com.beecodeai.daemon.v6',
      '/Users/test/service.plist',
    )

    expect(calls).toEqual([['kickstart', '-k', 'gui/501/com.beecodeai.daemon.v6']])
  })

  it('bootstraps the plist when the daemon was stopped and is no longer loaded', () => {
    const calls: string[][] = []
    startLaunchAgent(
      (args) => {
        calls.push(args)
        if (args[0] === 'kickstart') throw new Error('not loaded')
        return ''
      },
      'gui/501',
      'com.beecodeai.daemon.v6',
      '/Users/test/service.plist',
    )

    expect(calls).toEqual([
      ['kickstart', '-k', 'gui/501/com.beecodeai.daemon.v6'],
      ['bootstrap', 'gui/501', '/Users/test/service.plist'],
    ])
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
