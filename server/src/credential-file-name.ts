/**
 * 凭证名称规范化的唯一真源（TASK-CRED-01 §4.1/§4.9）。
 *
 * 两个名字职责分开（Boss 214809/214815/214820）：
 * - credentials.name（凭证展示名）用 normalizeDisplayName：只喂 Markdown 标签/UI，不进任何路径。
 * - credentialFiles.name（文件名）用 normalizeFileName：严格规范化后直接落盘 = prompt path = UI 名。
 *
 * 规范源只有本模块一处；daemon 只做安全校验（isSafeFileName），客户端不做规范化。
 */

/** 按 UTF-8 字节截断（不切开多字节字符）。 */
function capUtf8Bytes(value: string, maxBytes: number): string {
  let out = ''
  for (const ch of value) {
    if (Buffer.byteLength(out + ch, 'utf8') > maxBytes) break
    out += ch
  }
  return out
}

const CONTROL_CHARS = /[\p{Cc}\p{Zl}\p{Zp}]/gu
const FORMAT_CHARS = /\p{Cf}/gu

function basename(raw: string): string {
  return raw.split(/[/\\]/).pop() ?? raw
}

/**
 * 凭证展示名（credentials.name，只用于 Markdown 标签/UI，不进任何路径）：
 * basename → 去控制符/\p{Cf}/行分隔符 → 下划线转连字符 → 只保留 Unicode 字母/数字/组合符/空格/点/圆括号/连字符
 * → NFC/trim → 去首尾符号（保留开头点）→ 限长；空 → credential。
 */
export function normalizeDisplayName(raw: string): string {
  let name = basename(raw)
    .replace(CONTROL_CHARS, '')
    .replace(FORMAT_CHARS, '')
    .replace(/_/g, '-')
    .replace(/[^\p{L}\p{N}\p{M}.() -]/gu, '')
    .normalize('NFC')
    .trim()
  name = name.replace(/^[^\p{L}\p{N}.]+/u, '').replace(/[^\p{L}\p{N}]+$/u, '')
  if (name === '') return 'credential'
  return [...name].slice(0, 255).join('')
}

/**
 * 文件名（credentialFiles.name，直接落盘）：
 * basename → 去控制符/\p{Cf}/行分隔符 → NFC/小写/trim → 复合后缀（第一个点起，保 .env/.tar.gz）单独取出
 * → 主体只留 Unicode 字母 + ASCII 数字（其余连续 → 连字符，折叠、去首尾），空 → file
 * → Windows 保留名前缀 f-（规范化已去掉上标数字，表对输出可证完备）
 * → 开头点保留（.env 语义）；按 UTF-8 字节限长（保后缀）。
 *
 * 同一凭证内规范化重名由调用方拒绝（InvalidParams），本函数不做去重。
 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/

export function normalizeFileName(raw: string): string {
  let base = basename(raw)
    .replace(CONTROL_CHARS, '')
    .replace(FORMAT_CHARS, '')
    .normalize('NFC')
    .toLowerCase()
    .trim()
  let dotPrefix = ''
  const withoutLeadingDots = base.replace(/^\.+/, '')
  if (base.startsWith('.') && withoutLeadingDots !== '') {
    dotPrefix = '.'
    base = withoutLeadingDots
  }
  const dot = base.indexOf('.')
  const stemRaw = dot === -1 ? base : base.slice(0, dot)
  const extRaw = dot === -1 ? '' : base.slice(dot)
  let stem = stemRaw.replace(/[^\p{L}0-9]+/gu, '-').replace(/^-+|-+$/g, '') || 'file'
  if (WINDOWS_RESERVED.test(stem)) stem = `f-${stem}`
  let ext = extRaw
    .replace(/[^\p{L}0-9.]+/gu, '')
    .replace(/\.{2,}/g, '.')
    .replace(/\.+$/, '')
  ext = ext ? `.${capUtf8Bytes(ext.slice(1), 32)}` : ''
  let name = dotPrefix + stem + ext
  if (Buffer.byteLength(name, 'utf8') > 255) {
    const maxStem = 255 - Buffer.byteLength(ext, 'utf8') - dotPrefix.length
    name = dotPrefix + capUtf8Bytes(stem, maxStem).replace(/-+$/, '') + ext
  }
  return name
}
