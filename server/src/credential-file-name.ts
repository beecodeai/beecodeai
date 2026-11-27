/**
 * 凭证名称规范化的唯一真源（TASK-CRED-01 §4.1/§4.9）。
 *
 * 两个名字职责分开（Boss 214809/214815/214820）：
 * - credentials.name（凭证展示名）用 normalizeDisplayName：只喂 Markdown 标签/UI，不进任何路径。
 * - credentialFiles.name（文件名）用 normalizeFileName：严格规范化后直接落盘 = prompt path = UI 名。
 * - 任务临时凭证（createTemporary）的落盘名用 temporaryCredentialFileName：
 *   主体固定 tmp-credential，只保留展示名里的后缀，展示名的主体不进路径。
 *
 * 规范源只有本模块一处；daemon 只做安全校验（isSafeFileName），客户端不做规范化。
 */

import { randomInt } from 'node:crypto'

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

export function normalizeFileName(raw: string, fallback = 'file'): string {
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
  let stem = stemRaw.replace(/[^\p{L}0-9]+/gu, '-').replace(/^-+|-+$/g, '') || fallback
  if (WINDOWS_RESERVED.test(stem)) stem = `f-${stem}`
  let ext = extRaw
    .replace(/[^\p{L}0-9.]+/gu, '')
    .replace(/\.{2,}/g, '.')
    .replace(/\.+$/, '')
  ext = ext ? `.${capUtf8Bytes(ext.slice(1), 32)}` : ''
  let name = dotPrefix + stem + ext
  if (Buffer.byteLength(name, 'utf8') > 255) {
    const maxStem = 255 - Buffer.byteLength(ext, 'utf8') - dotPrefix.length
    name = dotPrefix + (capUtf8Bytes(stem, maxStem).replace(/-+$/, '') || fallback) + ext
  }
  return name
}

const BASE36 = '0123456789abcdefghijklmnopqrstuvwxyz'

/**
 * 上传文件的随机段：默认 8 位 base36（36^8 ≈ 2.8×10^12 种）。
 *
 * 只给任务文件磁盘名用；随机段由 Server 生成，接入器不生成、不改写名字（任务 45208）。
 * 撞名由接入器 wx 独占创建兜底，客户端按可恢复失败重试 start（换新随机段）。
 */
export function createDiskTag(length = 8): string {
  let tag = ''
  for (let index = 0; index < length; index += 1) tag += BASE36[randomInt(BASE36.length)]
  return tag
}

/**
 * 任务文件磁盘名：normalizeFileName 的规范化名 + 随机段，整名 ≤255 字节。
 *
 * - 后缀识别复用现有 temporaryFileSuffix（复合后缀 .tar.gz 整段、点文件 .env 整个），
 *   不在本函数里重拆；
 * - 随机段插在后缀前（db-backup.tar.gz → db-backup-k3f9a2m1.tar.gz）；
 * - 点文件整个作为后缀（.env → k3f9a2m1.env），随机段放在后缀前、不留前导连字符；
 * - 空名/纯符号名：normalizeFileName 的 fallback 传 workfile（workfile-<random>.<ext>）；
 * - 先给 `-` + 随机段留出字节，再截 stem，所以结果不会超过 255 字节。
 */
export function normalizeDiskName(raw: string, random: string): string {
  if (!/^[a-z0-9]{8}$/.test(random)) throw new Error('disk name random segment must be base36')
  const normalized = normalizeFileName(raw, 'workfile')
  const suffix = temporaryFileSuffix(normalized)
  const stem =
    suffix && suffix === normalized ? '' : normalized.slice(0, normalized.length - suffix.length)
  const allowed = Math.max(1, 255 - Buffer.byteLength(suffix, 'utf8') - random.length - 1)
  const capped = capUtf8Bytes(stem, allowed).replace(/-+$/u, '')
  if (!capped) return `${random}${suffix}`
  return `${capped}-${random}${suffix}`
}

/**
 * 任务临时凭证的落盘文件名（Boss 251301）：
 * 展示名 → normalizeFileName → 取后缀（dotfile 整个作为后缀；复合后缀保留；后缀主体限长 32 字节）
 * → `tmp-credential` + 后缀；无后缀就是 `tmp-credential`。
 *
 * 主体固定英文、带 tmp 标识，避免原文件名的中文/长度/特殊字符进入路径；
 * 原文件名主体保留在凭证展示名里（Agent 在 credential name 与 credential use 输出中可见）。
 * 同一凭证只有一个临时文件，固定主体不会撞名。
 */
export function temporaryCredentialFileName(displayName: string): string {
  const suffix = temporaryFileSuffix(normalizeFileName(displayName))
  return suffix ? `tmp-credential${suffix}` : 'tmp-credential'
}

/** 从已规范化的文件名取后缀；dotfile 整个作为后缀；含点超过 33 字节则不取后缀（与 normalizeFileName 的 32 字节后缀主体一致）。 */
export function temporaryFileSuffix(normalizedName: string): string {
  const firstDot = normalizedName.indexOf('.')
  if (firstDot === -1) return ''
  const suffix =
    firstDot === 0 && !normalizedName.slice(1).includes('.')
      ? normalizedName
      : normalizedName.slice(firstDot)
  return Buffer.byteLength(suffix, 'utf8') <= 33 ? suffix : ''
}
