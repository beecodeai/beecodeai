import { describe, expect, it } from 'vitest'
import { parseDiffDocument } from '@/utils/diff-document'
import corpusJson from '../../fixtures/diff-corpus/real-samples.json'

/**
 * 真实语料回归：最近 3 天线上实际出现的 diff 块（30 个「无法解析」样本 + 1 个多文件手写片段头样本），
 * 脱敏后只保留结构（路径、行数、标记），业务文案替换为占位。
 *
 * 断言的是四条验收口径：不降级、不泄漏文件头、片段与输入一致、文件分段符合基线。
 */
interface CorpusEntry {
  name: string
  files: number
  diff: string
}

const corpus = corpusJson as CorpusEntry[]

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const PSEUDO = /^@@(?![ ]*-\d)(?:\s+(.*))?$/
const FILE_HEADER = /^(--- |\+\+\+ |diff --git )/

describe('parseDiffDocument 真实语料回归', () => {
  it('语料已脱敏（不含中文）', () => {
    expect(corpus).toHaveLength(31)
    expect(corpus.filter((entry) => /[\u4e00-\u9fff]/.test(entry.diff))).toEqual([])
  })

  for (const entry of corpus) {
    it(entry.name, () => {
      const document = parseDiffDocument(entry.diff)

      // 1. 渲染器不校验行数，不该判失败
      expect(document.degraded).toBe('none')

      // 2. 文件头不得被当成增删行（多文件块必须真的分段）
      const leaked: string[] = []
      for (const file of document.files) {
        for (const block of file.blocks) {
          if (block.type === 'hunk') {
            for (const item of block.entries) {
              if (item.type === 'line' && FILE_HEADER.test(item.raw)) leaked.push(item.raw)
            }
          } else if (block.type === 'line' && FILE_HEADER.test(block.raw)) {
            leaked.push(block.raw)
          }
        }
      }
      expect(leaked).toEqual([])

      // 3. 片段与输入里的片段头一一对应；行号可信度只由片段头类型决定
      const declared = entry.diff.split('\n').filter((line) => HUNK.test(line) || PSEUDO.test(line))
      const hunks = document.files.flatMap((file) =>
        file.blocks.filter((block) => block.type === 'hunk'),
      )
      expect(hunks).toHaveLength(declared.length)
      expect(hunks.map((hunk) => hunk.lineNumbersKnown)).toEqual(
        declared.map((header) => HUNK.test(header)),
      )

      // 4. 文件分段（本轮基线快照）
      expect(document.files).toHaveLength(entry.files)
    })
  }
})
