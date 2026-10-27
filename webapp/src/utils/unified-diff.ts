/**
 * unified diff 解析 + 行内词级比较。
 *
 * 只做两件事：
 * 1. 把 diff 文本分类成行（文件头 / hunk / 增删 / 上下文 / 注释），按 hunk 行数判断边界；
 * 2. 对成对的删除/新增行做词级比较，标出这一行具体改了哪几个词。
 *
 * 词级比较本身用 jsdiff；中文先用 Intl.Segmenter 分词，避免 jsdiff 把中文词切成
 * `交提` 这类碎片。没有一个现成 diff 组件能同时兼容 annotated diff（hunk 间夹注释）
 * 和没有 @@ 的短 diff，所以这里保留一层薄解析；详见本任务提案。
 */

import { diffArrays, diffWordsWithSpace } from 'diff'

export type UnifiedDiffLineType = 'context' | 'added' | 'removed' | 'hunk' | 'meta' | 'text'

export interface DiffSegment {
  text: string
  changed: boolean
}

export interface UnifiedDiffLine {
  type: UnifiedDiffLineType
  text: string
  /** 仅成对的删除/新增行有；没有配对时整行按行级底色显示。 */
  segments?: DiffSegment[]
}

/** 行内比较的预算：整个 diff 共用一个 deadline，不是每对行各 100ms。 */
export const INTRA_LINE_DIFF_BUDGET_MS = 100

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const NO_NEWLINE = '\\ No newline at end of file'

/** 文件头只在一个 hunk 结束之后（或整段没有 hunk 时明确出现 diff --git/index）才认。 */
const FILE_HEADER_PREFIXES = [
  '--- ',
  '+++ ',
  'index ',
  'new file mode ',
  'deleted file mode ',
  'old mode ',
  'new mode ',
  'similarity index ',
  'rename from ',
  'rename to ',
  'copy from ',
  'copy to ',
  'Binary files ',
  'GIT binary patch',
]

let wordSegmenter: Intl.Segmenter | null | undefined

function getWordSegmenter(): Intl.Segmenter | null {
  if (wordSegmenter !== undefined) return wordSegmenter
  try {
    wordSegmenter =
      typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter('zh', { granularity: 'word' })
        : null
  } catch {
    wordSegmenter = null
  }
  return wordSegmenter
}

function tokenize(text: string): string[] | null {
  const segmenter = getWordSegmenter()
  if (!segmenter) return null
  return Array.from(segmenter.segment(text), (part) => part.segment)
}

function isFileHeader(raw: string): boolean {
  return FILE_HEADER_PREFIXES.some((prefix) => raw.startsWith(prefix))
}

function lineTypeForMarker(marker: string): UnifiedDiffLineType | null {
  if (marker === '+') return 'added'
  if (marker === '-') return 'removed'
  if (marker === ' ') return 'context'
  return null
}

function pushContentLine(lines: UnifiedDiffLine[], type: UnifiedDiffLineType, text: string): void {
  lines.push({ type, text })
}

/**
 * 把一行拆成词片段；优先 Segmenter + diffArrays，老环境回退 diffWordsWithSpace。
 * 返回 null 表示预算内没算完（调用方停止后续配对）。
 *
 * 分词是同步的、diffArrays 的 timeout 管不到；所以分词后要重新算剩余预算，
 * 不能用进入函数前的 timeout，否则 50KB 单行会变成 tokenize + 完整 timeout。
 */
function diffLine(
  oldText: string,
  newText: string,
  deadline: number,
): { old: DiffSegment[]; new: DiffSegment[] } | null {
  const oldTokens = tokenize(oldText)
  const newTokens = tokenize(newText)
  const remaining = Math.ceil(deadline - performance.now())
  if (remaining <= 0) return null

  if (oldTokens && newTokens) {
    const parts = diffArrays(oldTokens, newTokens, { timeout: remaining })
    if (!parts) return null
    const oldSegments: DiffSegment[] = []
    const newSegments: DiffSegment[] = []
    for (const part of parts) {
      const text = part.value.join('')
      if (!part.added) oldSegments.push({ text, changed: part.removed })
      if (!part.removed) newSegments.push({ text, changed: part.added })
    }
    return { old: oldSegments, new: newSegments }
  }

  const parts = diffWordsWithSpace(oldText, newText, { timeout: remaining })
  if (!parts) return null
  return {
    old: parts
      .filter((part) => !part.added)
      .map((part) => ({ text: part.value, changed: part.removed })),
    new: parts
      .filter((part) => !part.removed)
      .map((part) => ({ text: part.value, changed: part.added })),
  }
}

/**
 * 同一个变更块里，第 i 条删除行配第 i 条新增行；只做顺序配对，不做相似度匹配。
 * 预算用完就保留剩余行的行级底色。
 */
function markIntraLineDiffs(lines: UnifiedDiffLine[]): void {
  const deadline = performance.now() + INTRA_LINE_DIFF_BUDGET_MS
  let index = 0

  while (index < lines.length) {
    const first = lines[index]
    if (!first || (first.type !== 'removed' && first.type !== 'added')) {
      index += 1
      continue
    }

    const removed: UnifiedDiffLine[] = []
    const added: UnifiedDiffLine[] = []
    while (index < lines.length) {
      const line = lines[index]
      if (!line || (line.type !== 'removed' && line.type !== 'added')) break
      if (line.type === 'removed') removed.push(line)
      else added.push(line)
      index += 1
    }

    const pairCount = Math.min(removed.length, added.length)
    for (let pair = 0; pair < pairCount; pair += 1) {
      const now = performance.now()
      if (now >= deadline) return
      const removedLine = removed[pair]
      const addedLine = added[pair]
      if (!removedLine || !addedLine) continue
      const segments = diffLine(removedLine.text, addedLine.text, deadline)
      if (!segments) return
      if (segments.old.length > 0) removedLine.segments = segments.old
      if (segments.new.length > 0) addedLine.segments = segments.new
    }
  }
}

/**
 * 解析 unified diff。对不标准的输入（annotated diff、无 @@ 短 diff、行数写错）尽量
 * 按内容显示，不抛错；最坏情况是少一层底色。
 */
export function parseUnifiedDiff(source: string): UnifiedDiffLine[] {
  const rawLines = source.split(/\r?\n/)
  if (rawLines[rawLines.length - 1] === '') rawLines.pop()
  const hasHunks = rawLines.some((line) => HUNK_RE.test(line))
  let shortContentStarted = false

  const lines: UnifiedDiffLine[] = []
  let oldRemaining = 0
  let newRemaining = 0
  let inHunk = false
  // combined diff（diff --cc / @@@）行首是多列标记，不能按普通 -/+ 配对。
  let combined = false

  for (const raw of rawLines) {
    const hunk = HUNK_RE.exec(raw)
    if (hunk) {
      lines.push({ type: 'hunk', text: raw })
      oldRemaining = Number(hunk[2] ?? 1)
      newRemaining = Number(hunk[4] ?? 1)
      inHunk = true
      continue
    }

    // 新文件开始：任何位置都结束上一个 hunk。
    if (raw.startsWith('diff --git ')) {
      lines.push({ type: 'meta', text: raw })
      inHunk = false
      oldRemaining = 0
      newRemaining = 0
      // 这是新文件段：后面的 --- / +++ 又是段首头，不是内容行。
      shortContentStarted = false
      combined = false
      continue
    }

    // combined diff 从 diff --cc 一直到下一个 diff --git：多列语义，整段降级为文本。
    if (raw.startsWith('diff --cc ') || raw.startsWith('diff --combined ')) {
      lines.push({ type: 'meta', text: raw })
      combined = true
      inHunk = false
      oldRemaining = 0
      newRemaining = 0
      shortContentStarted = false
      continue
    }

    if (combined) {
      lines.push(
        raw.startsWith('--- ') || raw.startsWith('+++ ')
          ? { type: 'meta', text: raw }
          : { type: 'text', text: raw },
      )
      continue
    }

    // 片段从 @@@ 开始时同样无法按单列语义配对，从这里起按文本显示。
    if (raw.startsWith('@@@')) {
      lines.push({ type: 'text', text: raw })
      combined = true
      inHunk = false
      continue
    }

    // 辅助行不属于 hunk 计数；即使上一行已经把行数用完，也要当 meta。
    if (raw === NO_NEWLINE) {
      lines.push({ type: 'meta', text: raw })
      continue
    }

    if (inHunk && oldRemaining <= 0 && newRemaining <= 0) inHunk = false

    if (inHunk) {
      const type = lineTypeForMarker(raw[0] ?? '')
      if (type === 'added') {
        pushContentLine(lines, 'added', raw.slice(1))
        newRemaining -= 1
      } else if (type === 'removed') {
        pushContentLine(lines, 'removed', raw.slice(1))
        oldRemaining -= 1
      } else if (type === 'context') {
        pushContentLine(lines, 'context', raw.slice(1))
        oldRemaining -= 1
        newRemaining -= 1
      } else if (raw === '') {
        // hunk 里的空行是上下文（diff 工具会保留为空上下文行）。
        pushContentLine(lines, 'context', '')
        oldRemaining -= 1
        newRemaining -= 1
      } else {
        // 行数对不上或遇到无法识别的行：退出 hunk，按普通文本处理，不猜。
        lines.push({ type: 'text', text: raw })
        inHunk = false
      }
      continue
    }

    // hunk 外的 # 行是注释（允许前导空格）；不能落到短 diff 的 context 分支，
    // 否则 `  # 说明` 会被当成内容行、把后面的 --- 头也带成内容。
    if (raw.trimStart().startsWith('#')) {
      lines.push({ type: 'text', text: raw })
      continue
    }

    // hunk 外：完整 diff 的 --- / +++ 等才当文件头。
    if (hasHunks && isFileHeader(raw)) {
      lines.push({ type: 'meta', text: raw })
      continue
    }

    // 短 diff 的文件段开头：--- / +++ 是标题/文件头；出现内容行之后才按内容行处理。
    if (!hasHunks && !shortContentStarted && (raw.startsWith('--- ') || raw.startsWith('+++ '))) {
      lines.push({ type: 'meta', text: raw })
      continue
    }

    const type = lineTypeForMarker(raw[0] ?? '')
    if (!hasHunks && type) {
      pushContentLine(lines, type, raw.slice(1))
      shortContentStarted = true
    } else if (isFileHeader(raw)) {
      lines.push({ type: 'meta', text: raw })
    } else {
      lines.push({ type: 'text', text: raw })
    }
  }

  markIntraLineDiffs(lines)
  return lines
}
