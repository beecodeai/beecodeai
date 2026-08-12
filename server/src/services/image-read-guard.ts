/**
 * PreToolUse Hook — 阻止不支持视觉的纯文本模型主线程读取图片文件
 *
 * 纯文本模型（Mimo v2.5 Pro、DeepSeek 全系列等）不支持视觉理解。
 * 通过 Read 工具读取图片会被运行时转成 image_url 写进对话历史，
 * 而文本模型接口只接受 text，导致 HTTP 400 且历史被污染、会话持续失败。
 * 此 Hook 在主线程（agent_id 为空）调用 Read 图片时提前拦截，从源头阻止污染。
 *
 * 子 agent（如委托了 haiku 档的子 agent）的 Read 调用不受影响。
 *
 * 设计依据：
 * - SDK 的 Hook input 没有 model 字段（sdk.d.ts BaseHookInput 确认）
 * - agent_id 在子 agent 中存在，主线程为 undefined（sdk.d.ts JSDoc 确认）
 * - 模型信息通过 provider.env 传入（daemon doOpen 中获取）
 *
 * 相关任务：beecodeai_36、beecodeai_169
 */

import type {
  HookCallback,
  HookCallbackMatcher,
  HookJSONOutput,
  PreToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk'

/**
 * 已知不支持视觉理解的模型 pattern 列表（子串匹配，大小写不敏感）。
 *
 * 匹配策略：
 *  - "mimo-v2.5-pro"：Mimo v2.5 Pro 主线程不支持视觉（haiku 档 mimo-v2.5 支持，故用全名不用 "mimo"）。
 *  - "deepseek"：DeepSeek 全系列（V3/V4/R1）均为纯文本模型，OpenAI/Anthropic 兼容接口均不支持 image_url。
 *    使用 "deepseek" 子串可覆盖 "deepseek-v4-pro"、"deepseek-v4-pro[1m]" 等带后缀变体。
 *
 * 说明：Claude 全系列、GPT-4o/5 等视觉模型不在此列表，读图放行。
 */
const NO_VISION_MODEL_PATTERNS: readonly string[] = ['mimo-v2.5-pro', 'deepseek']

/**
 * 已知图片文件扩展名（不区分大小写）。
 */
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'bmp',
  'webp',
  'svg',
  'ico',
  'tiff',
  'tif',
  'heic',
  'heif',
  'avif',
])

/**
 * 从 provider.env 判断当前主模型是否不支持视觉理解。
 *
 * 模型名可能存放在不同的 env var 中，取决于 runtime：
 * - Claude runtime: ANTHROPIC_MODEL
 * - CodeBuddy runtime: CODEBUDDY_MODEL 或 OPENAI_MODEL
 *
 * 按 ANTHROPIC_MODEL → CODEBUDDY_MODEL → OPENAI_MODEL 优先级查找，
 * 覆盖所有 runtime 的模型命名习惯。
 */
function isNoVisionModel(providerEnv: Record<string, string>): boolean {
  const model =
    providerEnv.ANTHROPIC_MODEL ?? providerEnv.CODEBUDDY_MODEL ?? providerEnv.OPENAI_MODEL ?? ''
  const lower = model.toLowerCase()
  return NO_VISION_MODEL_PATTERNS.some((p) => lower.includes(p))
}

/**
 * 基于扩展名判断文件是否为图片。
 */
function isImageByExtension(filePath: string): boolean {
  const idx = filePath.lastIndexOf('.')
  if (idx === -1) return false
  const ext = filePath.slice(idx + 1).toLowerCase()
  return IMAGE_EXTENSIONS.has(ext)
}

/**
 * 创建 PreToolUse Hook 回调，阻止 Mimo v2.5 Pro 主线程读取图片。
 *
 * @param providerEnv - 从 provider.env（数据库）获取的环境变量，
 *                      包含 ANTHROPIC_MODEL 用于判断模型能力
 * @returns 仅用于主线程 PreToolUse Read 事件的 HookCallback
 */
export function createImageReadGuardHook(providerEnv: Record<string, string>): HookCallback {
  const noVision = isNoVisionModel(providerEnv)
  // 用于错误提示的模型标识：优先取主模型 env，避免 hardcode 特定模型名
  const modelName =
    providerEnv.ANTHROPIC_MODEL ??
    providerEnv.CODEBUDDY_MODEL ??
    providerEnv.OPENAI_MODEL ??
    'this model'

  return async (input, _toolUseID, _options): Promise<HookJSONOutput> => {
    // Gate 1: 非视觉模型？不拦截
    if (!noVision) return {}

    const hookInput = input as PreToolUseHookInput

    // Gate 2: Read 工具？不拦截
    if (hookInput.tool_name !== 'Read') return {}

    // Gate 3: 主线程？（agent_id 为 undefined = 主线程，有值 = 子 agent）
    // 子 agent 可能用了 haiku 档（支持视觉），放行
    //
    // 注意：CodeBuddy SDK 的 PreToolUseHookInput 类型声明缺 agent_id，
    // 但运行时 CLI 确实发送（CLI changelog + 源码确认）。使用双重 cast
    // 绕过类型声明缺口；Claude SDK 有 agent_id 声明，获取逻辑等价。
    if ((input as unknown as Record<string, unknown>).agent_id) return {}

    // Gate 4: 提取 file_path
    const toolInput = hookInput.tool_input as Record<string, unknown> | undefined
    const filePath = typeof toolInput?.file_path === 'string' ? toolInput.file_path : ''

    if (!filePath) return {}

    // Gate 5: 是图片？不拦截
    if (!isImageByExtension(filePath)) return {}

    // ===== 拦截图片读取 =====
    const reason = `${modelName} does not support visual understanding and cannot read images.`
    return {
      systemMessage: reason,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: [`Blocked Read of image file '${filePath}'.`, reason].join(' '),
      },
    }
  }
}

/**
 * 为 PreToolUse 事件构造 HookCallbackMatcher 列表。
 *
 * 仅在 provider 主模型不支持视觉理解时返回非空数组，
 * 避免在不需要拦截的场景下注册无用 hook。
 *
 * @returns 包含 Read matcher 的数组，或空数组
 */
export function buildImageReadGuardHooks(
  providerEnv: Record<string, string>,
): HookCallbackMatcher[] {
  if (!isNoVisionModel(providerEnv)) return []

  return [
    {
      matcher: 'Read',
      hooks: [createImageReadGuardHook(providerEnv)],
    },
  ]
}
