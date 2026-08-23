interface BuildMetadataEnvironment {
  BEECODEAI_BUILD_ID?: string
  BEECODEAI_BUILD_GIT_SHA?: string
  BEECODEAI_BUILD_CLAUDE_AGENT_SDK_VERSION?: string
  BEECODEAI_BUILD_PI_CODING_AGENT_VERSION?: string
}

export function resolveBuildMetadata(env: BuildMetadataEnvironment) {
  return {
    buildId: env.BEECODEAI_BUILD_ID || undefined,
    gitSha: env.BEECODEAI_BUILD_GIT_SHA || undefined,
    claudeAgentSdkVersion: env.BEECODEAI_BUILD_CLAUDE_AGENT_SDK_VERSION ?? '0.3.201',
    piCodingAgentVersion: env.BEECODEAI_BUILD_PI_CODING_AGENT_VERSION ?? '0.80.6',
  }
}

/** Values embedded in the Daemon executable by the production Bun build. */
const metadata = resolveBuildMetadata({
  BEECODEAI_BUILD_ID: process.env.BEECODEAI_BUILD_ID,
  BEECODEAI_BUILD_GIT_SHA: process.env.BEECODEAI_BUILD_GIT_SHA,
  BEECODEAI_BUILD_CLAUDE_AGENT_SDK_VERSION: process.env.BEECODEAI_BUILD_CLAUDE_AGENT_SDK_VERSION,
  BEECODEAI_BUILD_PI_CODING_AGENT_VERSION: process.env.BEECODEAI_BUILD_PI_CODING_AGENT_VERSION,
})
export const CLAUDE_AGENT_SDK_VERSION = metadata.claudeAgentSdkVersion
export const PI_CODING_AGENT_VERSION = metadata.piCodingAgentVersion
export const buildId = metadata.buildId
export const buildGitSha = metadata.gitSha
