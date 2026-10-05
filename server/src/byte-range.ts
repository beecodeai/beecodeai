import rangeParser from 'range-parser'

// 单段 Range 解析结果：
// - { kind: 'range' } 命中，返回闭区间 [start, end]，回 206；
// - { kind: 'unsatisfiable' } 请求语法有效但对当前 total 不可满足，需回 416 + Content-Range: bytes */total；
// - null 忽略该 Range（无 / 未知单位 / 格式非法 / 多段），调用方整段 200。
//
// 这是请求侧 Range 的唯一解析入口：附件与 Workfile 都从这里导入。
export type ParsedByteRange =
  | { kind: 'range'; start: number; end: number }
  | { kind: 'unsatisfiable' }
  | null

// 后缀形态 bytes=-k（RFC 9110 §14.1.2）。大小写不敏感、容忍 OWS。
//
// 这里在委托 range-parser 之前自己处理后缀，原因是 npm 发布工件 range-parser@1.3.0
// 把 bytes=-k (k >= total) 判成不可满足（-1），而 RFC 要求取整个 representation（可满足的 206）。
// 因此后缀一律走本分支：
// - k >= 1 且 total > 0 -> { start: max(0, total - k), end: total - 1 }（含 k >= total 的整段 -> 206）；
// - k == 0 或 total <= 0 -> 不可满足 -> 416。
//
// 注意：如果将来把不可满足也改判 416，仍必须保留这个后缀特判，否则合法的 suffix 请求会被错回 416。
const SUFFIX_RANGE = /^bytes\s*=\s*-\s*(\d+)\s*$/i

export function parseByteRange(header: string | undefined, total: number): ParsedByteRange {
  if (!header) return null
  const trimmed = header.trim()

  // 单位大小写不敏感（RFC 9110 §14.1）：非 bytes 单位 MUST ignore -> 整段 200。
  const equalsAt = trimmed.indexOf('=')
  if (equalsAt < 0) return null
  if (trimmed.slice(0, equalsAt).trim().toLowerCase() !== 'bytes') return null

  const suffix = SUFFIX_RANGE.exec(trimmed)
  if (suffix) {
    const length = Number(suffix[1])
    if (!Number.isSafeInteger(length) || length <= 0 || total <= 0) return { kind: 'unsatisfiable' }
    return { kind: 'range', start: Math.max(0, total - length), end: total - 1 }
  }

  const parsed = rangeParser(total, trimmed)
  if (parsed === -2) return null // 格式非法，忽略 -> 200
  if (parsed === -1) return { kind: 'unsatisfiable' } // 有效但不可满足 -> 416
  // 多段一律忽略（不做 multipart/byteranges；RFC 9110 §14.2 允许）。
  if (trimmed.includes(',')) return null
  const type = String(parsed.type ?? '')
    .trim()
    .toLowerCase()
  if (type !== 'bytes' || parsed.length !== 1) return null
  const [only] = parsed
  if (!only) return null
  const { start, end } = only
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
  if (start < 0 || end < start || start >= total) return null
  return { kind: 'range', start, end: Math.min(end, total - 1) }
}
