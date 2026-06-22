/**
 * 行级 diff 工具 — LCS 计算 + unified diff 格式输出
 *
 * 用于 Edit 工具展示 old_string/new_string 的差异。
 * 输出标准 unified diff 字符串，可直接用 shiki lang:diff 高亮。
 */

export type DiffLineType = 'context' | 'added' | 'removed'

export interface DiffLine {
  type: DiffLineType
  text: string
  oldLineNum?: number
  newLineNum?: number
}

/** 将文本拆分为行数组（保留空行，不添加末尾空行） */
function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * 使用 LCS（最长公共子序列）计算行级差异。
 * 返回每个差异行的类型和行号信息。
 */
export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = splitLines(oldText)
  const newLines = splitLines(newText)

  if (oldLines.length === 0 && newLines.length === 0) return []
  if (oldLines.length === 0) {
    return newLines.map((text, i) => ({ type: 'added', text, newLineNum: i + 1 }))
  }
  if (newLines.length === 0) {
    return oldLines.map((text, i) => ({ type: 'removed', text, oldLineNum: i + 1 }))
  }

  const m = oldLines.length
  const n = newLines.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0))

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1])
      }
    }
  }

  const result: DiffLine[] = []
  let i = m
  let j = n

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      result.unshift({
        type: 'context',
        text: oldLines[i - 1],
        oldLineNum: i,
        newLineNum: j,
      })
      i--
      j--
    } else if (j === 0 || (i > 0 && dp[i - 1][j] >= dp[i][j - 1])) {
      result.unshift({
        type: 'removed',
        text: oldLines[i - 1],
        oldLineNum: i,
      })
      i--
    } else {
      result.unshift({
        type: 'added',
        text: newLines[j - 1],
        newLineNum: j,
      })
      j--
    }
  }

  return result
}

/**
 * 将 DiffLine 数组格式化为标准 unified diff 文本。
 *
 * 示例输出：
 * --- a/file.ts
 * +++ b/file.ts
 * @@ -42,3 +42,3 @@
 * -old line
 * +new line
 *  context line
 */
export function formatUnifiedDiff(diffLines: DiffLine[], filename: string): string {
  if (diffLines.length === 0) {
    return `--- a/${filename}\n+++ b/${filename}`
  }

  const removed = diffLines.filter((l) => l.type === 'removed').length
  const added = diffLines.filter((l) => l.type === 'added').length
  const context = diffLines.filter((l) => l.type === 'context').length

  const firstOld = diffLines.find((l) => l.oldLineNum != null)?.oldLineNum ?? 1
  const firstNew = diffLines.find((l) => l.newLineNum != null)?.newLineNum ?? 1

  const header = [
    `--- a/${filename}`,
    `+++ b/${filename}`,
    `@@ -${firstOld},${context + removed} +${firstNew},${context + added} @@`,
  ]

  const body = diffLines.map((l) => {
    if (l.type === 'removed') return `-${l.text}`
    if (l.type === 'added') return `+${l.text}`
    return ` ${l.text}`
  })

  return [...header, ...body].join('\n')
}

/** compute + format 的组合便捷函数 */
export function generateUnifiedDiff(oldText: string, newText: string, filename: string): string {
  return formatUnifiedDiff(computeLineDiff(oldText, newText), filename)
}
