import antigravityMark from '@/assets/runtime-logos/antigravity-mark.png'
import claudeColor from '@/assets/runtime-logos/claude-color.svg'
import codebuddyColor from '@/assets/runtime-logos/codebuddy-color.svg'
import deepseekColor from '@/assets/runtime-logos/deepseek-color.svg'
import gooseOfficial from '@/assets/runtime-logos/goose-official.svg'
import kimiOfficial from '@/assets/runtime-logos/kimi-official.svg'
import mimoMark from '@/assets/runtime-logos/mimo-mark.png'
import openai from '@/assets/runtime-logos/openai.svg'
import opencode from '@/assets/runtime-logos/opencode.svg'
import pi from '@/assets/runtime-logos/pi.svg'
import qwenColor from '@/assets/runtime-logos/qwen-color.svg'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import { cn } from '@/lib/utils'

/**
 * runtimeType -> 本地打包 logo（不热链第三方）。
 * Codex 用 OpenAI 结、Goose/Kimi 用官方 SVG、MiMo 用官方 banner 裁出的 MIMO 字标。
 */
export const RUNTIME_LOGOS: Record<string, string> = {
  deepseekharness: deepseekColor,
  pi,
  claude: claudeColor,
  codex: openai,
  codebuddy: codebuddyColor,
  opencode,
  goose: gooseOfficial,
  kimicode: kimiOfficial,
  mimocode: mimoMark,
  qwencode: qwenColor,
  antigravity: antigravityMark,
}

/** 方形图标统一 16px；MiMo 是横向字标，用 12px 高、宽度自适应。 */
const RUNTIME_LOGO_SIZE: Record<string, string> = {
  mimocode: 'h-3 w-auto',
}

/**
 * Runtime 图标：前端把 type 映射为本地 logo，展示名取 Web 端目录（runtime-labels），
 * 不出坏图标；纯文字或 logo 都带 aria-label/title 全名。
 */
export function RuntimeLogo({
  runtimeType,
  className,
}: {
  runtimeType: string
  className?: string
}) {
  const label = getRuntimeLabel(runtimeType)
  const src = RUNTIME_LOGOS[runtimeType]
  if (!src)
    return (
      <span className={cn('shrink-0 text-[12px] text-muted-foreground', className)}>{label}</span>
    )
  return (
    <img
      src={src}
      alt={label}
      title={label}
      aria-label={label}
      className={cn('shrink-0', RUNTIME_LOGO_SIZE[runtimeType] ?? 'h-4 w-4', className)}
    />
  )
}
