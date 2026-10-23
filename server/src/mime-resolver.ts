import { open } from 'node:fs/promises'
import { fileTypeFromBuffer } from 'file-type'
import { charset as mimeCharset, lookup as mimeLookup } from 'mime-types'

/**
 * MIME 读时派生，不落库：
 * - 扩展名/内容规则会演进，读时派生让历史附件自动收敛，避免按上传时间分叉；
 * - 常见类型只查表（亚微秒），未知扩展名最多读 8000 字节，远小于一次网络往返；
 * - 附件不可变、Workfile 正文可变，两者都只应有一个当前真源。
 * 只有出现「按类型筛选大量附件」或附件存储变慢/远端时，才重新评估持久化。
 */

/**
 * 未知扩展名正文的探测窗口。
 * 与 Git buffer_is_binary() 的 FIRST_FEW_BYTES（xdiff-interface.c）一致：
 * 样本内含 null byte 视为二进制，否则视为文本；窗口外的字节不参与判定。
 */
const PROBE_LIMIT_BYTES = 8000

/**
 * 封闭扩展名 override。
 * mime-types 认不出这些扩展名（或像 rs 一样误判）时会落到样本探测 → text/plain，
 * Content-Type 不稳定、也没有对应的代码高亮语言；这里按扩展名给出确定类型。
 */
const MIME_OVERRIDES: Record<string, string> = {
  ts: 'text/javascript',
  tsx: 'text/javascript',
  py: 'text/x-python',
  jsonl: 'application/x-ndjson',
  ndjson: 'application/x-ndjson',
  go: 'text/x-go',
  kt: 'text/x-kotlin',
  kts: 'text/x-kotlin',
  swift: 'text/x-swift',
  rb: 'text/x-ruby',
  env: 'text/x-dotenv',
  diff: 'text/x-diff',
  patch: 'text/x-patch',
  // mime-types 把 .rs 误判为 application/rls-services+xml（Rail 服务），纠正为 Rust 源文件
  rs: 'text/x-rust',
  // 以下是文本源码，但 mime-types 给了 application/* 或错误的二进制类型。
  // 统一 text/plain（不新增 text/x-* 子类型）：App 内走文本预览，系统“打开方式”也能找到文本查看器。
  bat: 'text/plain',
  dart: 'text/plain',
  pl: 'text/plain',
  pm: 'text/plain',
  tex: 'text/plain',
  tcl: 'text/plain',
  scm: 'text/plain',
  dtd: 'text/plain',
  srt: 'text/plain',
}

const TEXT_APPLICATION_MIMES = new Set([
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-ndjson',
])

function addCharset(mime: string): string {
  const charset = mimeCharset(mime)
  if (charset) return `${mime}; charset=${charset.toLowerCase()}`
  if (mime.startsWith('text/') || TEXT_APPLICATION_MIMES.has(mime)) {
    return `${mime}; charset=utf-8`
  }
  return mime
}

/**
 * 扩展名取最后一个点之后的内容：没有点的文件名（Dockerfile、deploy）没有扩展名，
 * 不能被当成扩展名去查库（mime-types 里 deploy/run/install 恰好是别的格式的扩展名）。
 * 点文件（.env）仍取最后一个点后的内容，保持 text/x-dotenv 行为；basename 只按路径分隔符切，
 * 避免目录名里的点参与判定。
 */
function filenameExtension(filename: string): string {
  const base = filename.slice(Math.max(filename.lastIndexOf('/'), filename.lastIndexOf('\\')) + 1)
  const dot = base.lastIndexOf('.')
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/** Layer 1/2：封闭 override + mime-types 标准库。扩展名未知时返回 undefined。 */
export function resolveKnownContentType(filename: string): string | undefined {
  const extension = filenameExtension(filename)
  const mime = MIME_OVERRIDES[extension] ?? mimeLookup(extension) ?? undefined
  return mime ? addCharset(mime) : undefined
}

/**
 * Layer 3：未知扩展名按样本判定。先用 file-type（magic number）识别真实内容，
 * 命中即可内联预览无扩展名的图片/音频/视频/PDF；未命中退回 null-byte 的文本/二进制判定。
 *
 * file-type 的 `fileTypeFromBuffer` 是异步 API，因此本函数必须 await。
 * 空样本（0 字节文件）取 application/octet-stream，比 text/plain 更安全。
 */
export async function resolveSampleContentType(
  filename: string,
  sample: Uint8Array,
): Promise<string> {
  const known = resolveKnownContentType(filename)
  if (known) return known
  if (sample.length === 0) return 'application/octet-stream'
  const detected = await fileTypeFromBuffer(sample)
  if (detected) return detected.mime
  return sample.includes(0) ? 'application/octet-stream' : 'text/plain'
}

/** 面向本地磁盘文件的入口：已知扩展名零读取，未知扩展名探测前 8000 bytes。 */
export async function resolveFileContentType(filename: string, filePath: string): Promise<string> {
  const known = resolveKnownContentType(filename)
  if (known) return known

  const handle = await open(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(PROBE_LIMIT_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, PROBE_LIMIT_BYTES, 0)
    return await resolveSampleContentType(filename, buffer.subarray(0, bytesRead))
  } finally {
    await handle.close()
  }
}
