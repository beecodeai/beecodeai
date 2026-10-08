/**
 * 资源引用的 Markdown 生成 —— 文本预览、图片预览、文件操作 Sheet 共用。
 *
 * 引用必须使用 canonical `mention://` ref（不是签名 URL）：它不带访问凭证。
 */

/** 链接文字只转义可能破坏 Markdown 结构的字符；URL 部分是 canonical ref，无需转义。 */
export function escapeMarkdownLinkText(text: string): string {
  return text.replace(/([\\[\]])/g, '\\$1')
}

/**
 * 生成可直接粘贴到评论 / 聊天 / 其他任务的资源引用。
 * 图片用 `![名](ref)`（与上传附件插入正文一致），文件用 `[名](ref)`。
 */
export function buildFileReferenceMarkdown(
  filename: string,
  src: string,
  options: { image?: boolean } = {},
): string {
  return `${options.image ? '!' : ''}[${escapeMarkdownLinkText(filename)}](${src})`
}
