/**
 * error-marker.ts — 错误标记解析器
 *
 * chat 服务层用 `*[...]*` 格式在文本 block 里挂载错误信息。
 * 本模块提供纯函数解析该标记，供 UI 层做差异化渲染。
 *
 * 约定：
 *   - 格式：`*[<message>]*`（可有前置空白/换行）
 *   - 「会话已失效」「会话已关闭」类 → offerRefresh=true（展示「刷新会话」CTA）
 *   - 其他错误 → offerRefresh=false
 */

/** parseErrorMarker 的返回值 */
export interface ErrorMarkerResult {
  /** 是否是错误标记 block */
  isError: boolean
  /** 剥离 *[...]* 包裹后的纯文字，仅 isError=true 时有意义 */
  message: string
  /** 是否展示「刷新会话」CTA（仅会话失效/关闭类错误） */
  offerRefresh: boolean
}

/** 需要展示「刷新对话」CTA 的关键词前缀 */
// 兼容新旧两种运行时错误文案：运行时的文案不在本仓库，改词期间两者都要匹配
const REFRESH_KEYWORDS = ['对话已失效', '对话已关闭', '会话已失效', '会话已关闭']

/**
 * 解析文本 block 内容，判断是否为错误标记。
 *
 * @param content - TextBlock.content 原始字符串（可含前置换行）
 * @returns ErrorMarkerResult
 */
export function parseErrorMarker(content: string): ErrorMarkerResult {
  // 标记格式：可选空白/换行 + *[ + 内容 + ]*
  const trimmed = content.trimStart()
  const match = trimmed.match(/^\*\[([\s\S]*?)\]\*$/)
  if (!match) {
    return { isError: false, message: '', offerRefresh: false }
  }
  const message = match[1] ?? ''
  const offerRefresh = REFRESH_KEYWORDS.some((kw) => message.startsWith(kw))
  return { isError: true, message, offerRefresh }
}
