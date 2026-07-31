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

/** Enable all GFM syntax supported by the app except automatic URL and email links. */
export const remarkGfmWithoutAutolinks: Plugin = function () {
  const data = this.data() as GfmParserData
  const micromarkExtensions = data.micromarkExtensions ?? []
  const fromMarkdownExtensions = data.fromMarkdownExtensions ?? []
  data.micromarkExtensions = micromarkExtensions
  data.fromMarkdownExtensions = fromMarkdownExtensions

  micromarkExtensions.push(gfmFootnote(), gfmStrikethrough(), gfmTable(), gfmTaskListItem())
  fromMarkdownExtensions.push(
    gfmFootnoteFromMarkdown(),
    gfmStrikethroughFromMarkdown(),
    gfmTableFromMarkdown(),
    gfmTaskListItemFromMarkdown(),
  )
}
