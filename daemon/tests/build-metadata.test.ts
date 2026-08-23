import { describe, expect, it } from 'vitest'
import { resolveBuildMetadata } from '../src/build-metadata'

describe('build metadata', () => {
  it('uses build-time environment values when present', () => {
    expect(
      resolveBuildMetadata({
        BEECODEAI_BUILD_ID: '20260817014500-b63117124298',
        BEECODEAI_BUILD_GIT_SHA: 'b63117124298abcdef0123456789abcdef012345',
        BEECODEAI_BUILD_CLAUDE_AGENT_SDK_VERSION: '9.8.7',
        BEECODEAI_BUILD_PI_CODING_AGENT_VERSION: '6.5.4',
      }),
    ).toEqual({
      buildId: '20260817014500-b63117124298',
      gitSha: 'b63117124298abcdef0123456789abcdef012345',
      claudeAgentSdkVersion: '9.8.7',
      piCodingAgentVersion: '6.5.4',
    })
  })
})
