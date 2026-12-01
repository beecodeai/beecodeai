import type { AgentResponse } from '@/lib/schemas/agents-api'

export type ToolsMode = NonNullable<AgentResponse['toolsMode']>

const TOOLS_MODE_LABELS: Record<ToolsMode, string> = {
  native: '标准模式',
  ptc: 'PTC 模式',
  codemode: '代码模式',
}

/** 选择器副标题：DSH 两项沿用原文案，代码模式只补自己的那一项。 */
const TOOLS_MODE_DESCRIPTIONS: Record<ToolsMode, string> = {
  native: '功能完整的编码智能体',
  ptc: '能力和标准模式相同，更高效更省Token',
  codemode: '写脚本批量调用工具，更省 Token',
}

/** 调用方先按 runtime 的候选顺序补默认值（DSH=ptc，Pi=native），不要在这里猜 runtime。 */
export function formatToolsMode(mode: ToolsMode): string {
  return TOOLS_MODE_LABELS[mode]
}

export function formatToolsModeDescription(mode: ToolsMode): string {
  return TOOLS_MODE_DESCRIPTIONS[mode]
}
