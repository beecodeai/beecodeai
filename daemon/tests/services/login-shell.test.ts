import { describe, expect, it } from 'vitest'
import {
  BASH_LOGIN_EXEC_SCRIPT,
  buildLoginSeed,
  buildLoginShellInvocation,
  SYSTEM_LOGIN_PATH,
} from '../../src/services/login-shell'

describe('buildLoginSeed', () => {
  it('constructs an exact allowlisted environment instead of inheriting daemon state', () => {
    const seed = buildLoginSeed({
      sourceEnv: {
        HOME: '/home/test user',
        USER: 'tester',
        LOGNAME: 'tester',
        SHELL: '/bin/zsh',
        LANG: 'en_US.UTF-8',
        LANGUAGE: 'en_US:en',
        LC_ALL: 'C.UTF-8',
        BEECODEAI_ENV: 'v5',
        BEECODEAI_DIR: '/data/beecodeai',
        PATH: '/project/node/bin:/usr/bin',
        NODE_OPTIONS: '--require malicious.js',
        BASH_ENV: '/tmp/bash-env',
        BEECODEAI_AGENT_ID: 'old-agent',
        HTTPS_PROXY: 'http://daemon-proxy',
      },
      port: '9689',
    })

    expect(seed).toEqual({
      HOME: '/home/test user',
      USER: 'tester',
      LOGNAME: 'tester',
      SHELL: '/bin/bash',
      PATH: SYSTEM_LOGIN_PATH,
      LANG: 'en_US.UTF-8',
      LANGUAGE: 'en_US:en',
      LC_ALL: 'C.UTF-8',
      BEECODEAI_ENV: 'v5',
      BEECODEAI_DIR: '/data/beecodeai',
      BEECODEAI_PORT: '9689',
    })
  })
})

describe('buildLoginShellInvocation', () => {
  it('uses one fixed bash login exec protocol and preserves argv boundaries', () => {
    const invocation = buildLoginShellInvocation({
      cwd: '/tmp/project with spaces/$literal',
      executable: '/opt/Node Versions/node',
      args: ['worker entry.js', '--value', '$HOME', 'quote\'and"double'],
      env: { HOME: '/home/tester' },
    })

    expect(invocation).toEqual({
      executable: '/bin/bash',
      args: [
        '-lic',
        BASH_LOGIN_EXEC_SCRIPT,
        'beecodeai-login',
        '--',
        '/opt/Node Versions/node',
        'worker entry.js',
        '--value',
        '$HOME',
        'quote\'and"double',
      ],
      cwd: '/tmp/project with spaces/$literal',
      env: { HOME: '/home/tester' },
    })
  })

  it('uses the same fixed login protocol when command stdout is captured on fd 3', () => {
    const invocation = buildLoginShellInvocation({
      cwd: '/tmp/project',
      executable: '/bin/bash',
      args: ['-c', 'printf result'],
      env: { HOME: '/home/tester' },
      stdoutFd3: true,
    })

    expect(invocation.args).toEqual([
      '-lic',
      BASH_LOGIN_EXEC_SCRIPT,
      'beecodeai-login',
      '--stdout-fd3',
      '/bin/bash',
      '-c',
      'printf result',
    ])
  })
})
