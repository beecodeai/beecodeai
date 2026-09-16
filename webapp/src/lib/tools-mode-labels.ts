import type { AgentResponse } from '@/lib/schemas/agents-api'

export type ToolsMode = NonNullable<AgentResponse['toolsMode']>

const TOOLS_MODE_LABELS: Record<ToolsMode, string> = {
  native: '标准模式',
  ptc: 'PTC 模式',
}

/** `null`（历史 Agent 未选择）与 `native` 同义，都显示为「标准模式」。 */
export function formatToolsMode(mode: ToolsMode | null | undefined): string {
  return TOOLS_MODE_LABELS[mode ?? 'native']
}
