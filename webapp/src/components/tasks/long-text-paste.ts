/**
 * 长文本粘贴转附件：阈值、标题提取、附件文件名。
 *
 * 只处理纯文本粘贴；图片粘贴、文件选择、拖拽仍走原有链路。
 * 标题复用任务标题的提取逻辑（extractTaskTitle），链接文字用标题，
 * 服务端文件名用清洗后的标题 + .md；标题为空时回退时间戳。
 */
import { extractTaskTitle } from '@/lib/markdown-plain-text'

/**
 * 超过这个长度（UTF-16 码元，trim 后）的粘贴文本自动转附件。
 *
 * 依据：生产只读采样 10,292 条用户评论，p50=44、p90=134、p99=407；
 * ≥400 只占 1.04%，其中 95.3% 是多行文档；最旧 200 个任务 p99=370。
 */
export const LONG_TEXT_PASTE_THRESHOLD = 400

/** 标题提取只看开头，避免 10 MiB 文本解析卡顿。 */
const TITLE_PARSE_MAX_CHARS = 4_000
const DISPLAY_TITLE_MAX_CHARS = 80
const FILENAME_MAX_CHARS = 60

export function shouldConvertPastedText(text: string): boolean {
  return text.trim().length >= LONG_TEXT_PASTE_THRESHOLD
}

export interface PastedTextAttachment {
  /** 上传用的 Markdown 文件；文件名是清洗后的标题 + .md */
  file: File
  /** 正文链接文字（标题）；不带 .md */
  displayName: string
}

/**
 * 生成粘贴文本的附件与展示标题。
 *
 * - 标题 = extractTaskTitle(前 4,000 字)，合并空白、最多 80 字；为空回退时间戳。
 * - 文件名 = 标题清洗（非法字符、首尾点/空格）+ 最多 60 字 + .md；为空回退时间戳。
 * - 内容原样保存，不 trim、不改写。
 */
export function createPastedTextAttachment(text: string, now = new Date()): PastedTextAttachment {
  const fallback = '粘贴内容-' + formatStamp(now)
  const extracted = normalizeTitle(extractTaskTitle(text.slice(0, TITLE_PARSE_MAX_CHARS)))
  const displayName = truncateText(extracted || fallback, DISPLAY_TITLE_MAX_CHARS)
  const filenameBase = sanitizeFilename(displayName) || fallback
  const filename = truncateText(filenameBase, FILENAME_MAX_CHARS) + '.md'
  return {
    file: new File([text], filename, { type: 'text/markdown' }),
    displayName,
  }
}

function normalizeTitle(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function truncateText(value: string, max: number): string {
  const chars = Array.from(value)
  if (chars.length <= max) return value
  return chars.slice(0, max - 1).join('') + '…'
}

function sanitizeFilename(value: string): string {
  return Array.from(value)
    .map((char) => {
      const code = char.codePointAt(0) ?? 0
      if (code < 0x20 || /[\\/:*?"<>|]/.test(char)) return '-'
      return char
    })
    .join('')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
}

function formatStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('')
}
