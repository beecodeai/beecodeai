/**
 * 生成可直接粘贴的 Markdown 引用。
 *
 * CLI 只返回链接目标（attachmentRef / workfileRef）时，Agent 需要手工拼 []()，
 * 漏方括号就会变成裸文本：服务端不登记附件、Webapp 也点不开。这里按 mediaType
 * 生成完整引用，让 Agent 原样粘贴即可。
 */

import { escapeMarkdownLinkText } from '../utils/markdown-link.js'

export type MarkdownReferenceField = 'attachmentRef' | 'workfileRef'

export { escapeMarkdownLinkText }

/**
 * 生成引用；`form` 指定时按调用方给的形态（`--attach` 尊重用户写的 `![]()` / `[]()`），
 * 不传时沿用 mediaType 推断（Server 返回的附件元数据只有 mediaType 可用）。
 */
export function buildMarkdownReference(
  ref: string,
  filename: string,
  mediaType: string | undefined,
  form?: 'image' | 'link',
): string {
  const label = escapeMarkdownLinkText(filename)
  const image = form === undefined ? mediaType?.startsWith('image/') === true : form === 'image'
  return image ? `![${label}](${ref})` : `[${label}](${ref})`
}

/**
 * 把 markdownRef 合并进 CLI 输出（TOON 与 --json 都包含）。
 *
 * 字段缺失或类型不符时原样返回：上传/创建已经成功，不能因为一个展示字段
 * 把成功变成失败；旧 Server 没有 mediaType 时按普通链接处理。
 */
export function withMarkdownReference(
  result: Record<string, unknown>,
  refField: MarkdownReferenceField,
): Record<string, unknown> {
  const ref = result[refField]
  const filename = result.filename
  if (typeof ref !== 'string' || typeof filename !== 'string') return result
  const mediaType = typeof result.mediaType === 'string' ? result.mediaType : undefined
  return { ...result, markdownRef: buildMarkdownReference(ref, filename, mediaType) }
}
