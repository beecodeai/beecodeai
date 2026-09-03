export const runtimeProviderProfiles = Object.freeze({
  claude: 'anthropic',
  codex: 'openaiResponses',
  opencode: 'openai',
  codebuddy: 'openai',
  goose: 'anthropic',
  mimocode: 'deepseek',
  qwencode: 'anthropic',
  kimicode: 'anthropic',
  pi: 'openai',
})

export function assertRuntimeType(runtimeType) {
  if (!Object.hasOwn(runtimeProviderProfiles, runtimeType)) {
    throw new Error(`Unsupported runtime: ${runtimeType}`)
  }
  return runtimeType
}
