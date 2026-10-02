import { gfmFootnoteFromMarkdown } from 'mdast-util-gfm-footnote'
import { gfmStrikethroughFromMarkdown } from 'mdast-util-gfm-strikethrough'
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table'
import { gfmTaskListItemFromMarkdown } from 'mdast-util-gfm-task-list-item'
import { gfmFootnote } from 'micromark-extension-gfm-footnote'
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough'
import { gfmTable } from 'micromark-extension-gfm-table'
import { gfmTaskListItem } from 'micromark-extension-gfm-task-list-item'
import type { Plugin } from 'unified'

type GfmParserData = {
  micromarkExtensions?: ReturnType<typeof gfmFootnote>[]
  fromMarkdownExtensions?: ReturnType<typeof gfmFootnoteFromMarkdown>[]
}

/**
 * Enable all GFM syntax supported by the app except automatic URL and email links,
 * and single-tilde strikethrough (see the note at the gfmStrikethrough call).
 */
export const remarkGfmWithoutAutolinks: Plugin = function () {
  const data = this.data() as GfmParserData
  const micromarkExtensions = data.micromarkExtensions ?? []
  const fromMarkdownExtensions = data.fromMarkdownExtensions ?? []
  data.micromarkExtensions = micromarkExtensions
  data.fromMarkdownExtensions = fromMarkdownExtensions

  micromarkExtensions.push(
    gfmFootnote(),
    // 单个 ~ 不当作删除线：数值区间（如 0.4~2.7s）远多于单波浪号删除线，
    // 且输入框是纯文本、无法预览删除线，一次误触发会吞掉整段文字。
    // `~~text~~` 不受影响；GFM 规范本身也禁止单波浪号删除线。
    gfmStrikethrough({ singleTilde: false }),
    gfmTable(),
    gfmTaskListItem(),
  )
  fromMarkdownExtensions.push(
    gfmFootnoteFromMarkdown(),
    gfmStrikethroughFromMarkdown(),
    gfmTableFromMarkdown(),
    gfmTaskListItemFromMarkdown(),
  )
}
