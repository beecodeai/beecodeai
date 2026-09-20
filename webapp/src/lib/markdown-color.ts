/**
 * Markdown 行内代码里的颜色模型识别（GitHub 风格颜色可视化的基础）。
 *
 * 只接受整段文本恰好是一个颜色值（无前后空格）；不合法返回 null。
 * 支持 HEX（6/8 位，8 位含 alpha）与 rgb(a) / hsl(a)。
 * 3/4 位 hex 取值空间太小，与 #编号（任务/记忆/PR）无法区分，不识别。
 */

function isHex(text: string): boolean {
  return /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(text)
}

function isRgbChannel(part: string): boolean {
  if (!/^\d{1,3}$/.test(part)) return false
  const value = Number(part)
  return value >= 0 && value <= 255
}

function isAlpha(part: string): boolean {
  if (part.endsWith('%')) {
    if (!/^\d{1,3}(?:\.\d+)?%$/.test(part)) return false
    const value = Number(part.slice(0, -1))
    return value >= 0 && value <= 100
  }
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(part)) return false
  const value = Number(part)
  return value >= 0 && value <= 1
}

function isHue(part: string): boolean {
  if (!/^\d{1,3}(?:\.\d+)?$/.test(part)) return false
  const value = Number(part)
  return value >= 0 && value <= 360
}

function isPercentage(part: string): boolean {
  if (!/^\d{1,3}(?:\.\d+)?%$/.test(part)) return false
  const value = Number(part.slice(0, -1))
  return value >= 0 && value <= 100
}

export function parseMarkdownColor(text: string): string | null {
  if (isHex(text)) return text
  const match = /^(rgba?|hsla?)\((.*)\)$/i.exec(text)
  if (!match) return null
  const name = (match[1] ?? '').toLowerCase()
  const args = (match[2] ?? '').split(',').map((part) => part.trim())
  if (args.some((part) => part === '')) return null
  const expectsAlpha = name === 'rgba' || name === 'hsla'
  if (args.length !== (expectsAlpha ? 4 : 3)) return null
  if (name === 'rgb' || name === 'rgba') {
    if (!args.slice(0, 3).every(isRgbChannel)) return null
  } else {
    const [hue, saturation, lightness] = args
    if (!hue || !saturation || !lightness) return null
    if (!isHue(hue) || !isPercentage(saturation) || !isPercentage(lightness)) return null
  }
  const alpha = args[3]
  if (expectsAlpha && (alpha === undefined || !isAlpha(alpha))) return null
  return text
}
