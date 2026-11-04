/**
 * unified diff 的结构化解析。
 *
 * 标准 diff 交给 jsdiff 的 parsePatch；我们只做三件事：
 * 1. 把 hunk 内的 raw `#` 说明/空行剥离，记录锚点，解析后按锚点回填；
 * 2. 文件头（index/mode/rename/binary）补进 DiffFile，parsePatch 不保留这些原行；
 * 3. 短 diff、计数异常、手写片段头都按内容渲染：渲染器不校验行数，只有 combined 退回原文。
 *
 * 词级比较用 diffLines 对齐相同行，再对变化组整块 diffWords（中文用 Segmenter），
 * 不再按第 i 条删除配第 i 条新增。
 */

import { diffArrays, diffLines, diffWordsWithSpace, parsePatch } from 'diff'

export type DiffSegment = { text: string; changed: boolean }

export type RawLine = { type: 'raw'; raw: string; text: string }
export type DiffNote = { type: 'note'; raw: string; text: string }

export type DiffLine = {
  type: 'line'
  kind: 'context' | 'added' | 'removed' | 'noNewline'
  raw: string
  text: string
  oldLine?: number
  newLine?: number
  segments?: DiffSegment[]
}

export type DiffHunk = {
  type: 'hunk'
  header: RawLine
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lineNumbersKnown: boolean
  section: string
  entries: Array<DiffLine | DiffNote>
}

export type DiffFile = {
  oldPath: string | null
  newPath: string | null
  change: 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'unknown'
  isBinary: boolean
  oldMode?: string
  newMode?: string
  blocks: Array<RawLine | DiffLine | DiffHunk | DiffNote>
}

export type DiffDocument = {
  raw: string
  preamble: Array<RawLine | DiffNote>
  files: DiffFile[]
  /** 只有组合 diff 需要退回原文；行数不符、手写片段头都按内容渲染，不算降级。 */
  degraded: 'none' | 'combined'
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/
/** 手写片段头：`@@ 说明` 或单独 `@@`，没有行号。只用于分段与分组，不校验、不补行号。 */
const PSEUDO_HUNK_RE = /^@@(?![ ]*-\d)(?:\s+(.*))?$/
const NO_NEWLINE = '\\ No newline at end of file'
const INTRA_LINE_DIFF_BUDGET_MS = 100

type SegmentKind = 'git' | 'combined' | 'short'

type Segment = {
  kind: SegmentKind
  lines: string[]
}

type HunkItem = {
  kind: 'hunk'
  header: string
  content: string[]
  notes: Array<{ anchor: number; raw: string }>
}

type Item = RawLine | DiffNote | HunkItem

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

function stripPath(path: string | undefined | null): string | null {
  if (!path) return null
  if (path === '/dev/null') return null
  return path.replace(/^[ab]\//, '')
}

function parseShortPath(line: string, prefix: string): string | null {
  const value = line.slice(prefix.length).split('\t')[0]?.trim() ?? ''
  if (!value || value === '/dev/null') return null
  return stripPath(value)
}

function noteText(raw: string): string {
  return raw.replace(/^#\s?/, '')
}

function rawLine(line: string): RawLine {
  return { type: 'raw', raw: line, text: line }
}

function noteLine(line: string): DiffNote {
  return { type: 'note', raw: line, text: noteText(line) }
}

function isMarker(line: string): boolean {
  return line.startsWith(' ') || line.startsWith('+') || line.startsWith('-')
}

function isPseudoHunkHeader(line: string): boolean {
  return PSEUDO_HUNK_RE.test(line)
}

function isHunkHeader(line: string): boolean {
  return HUNK_RE.test(line) || isPseudoHunkHeader(line)
}

/** 该文件头之后、下一个文件头之前，是否还有可识别的片段头（标准或手写）。 */
function hasHunkAhead(lines: string[], from: number): boolean {
  for (let index = from + 2; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.startsWith('--- ') && (lines[index + 1] ?? '').startsWith('+++ ')) return false
    if (isHunkHeader(line)) return true
  }
  return false
}

/**
 * 一个块里出现多组 `---/+++` 文件头（没有各自的 diff --git）时，按文件切开。
 * 只有后面确实还有片段头才切：hunk 内容里以 `--`/`++` 开头的行不算文件头。
 */
function splitFileSections(lines: string[]): string[][] {
  const sections: string[][] = []
  let current: string[] = []
  let sawHunk = false

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const next = lines[index + 1] ?? ''
    if (
      sawHunk &&
      line.startsWith('--- ') &&
      next.startsWith('+++ ') &&
      hasHunkAhead(lines, index)
    ) {
      sections.push(current)
      current = []
      sawHunk = false
    }
    current.push(line)
    if (isHunkHeader(line)) sawHunk = true
  }
  if (current.length > 0) sections.push(current)
  return sections
}

function splitSegments(lines: string[]): { preamble: string[]; segments: Segment[] } {
  const preamble: string[] = []
  const segments: Segment[] = []
  let current: Segment | null = null

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      current = { kind: 'git', lines: [line] }
      segments.push(current)
      continue
    }
    if (line.startsWith('diff --cc ') || line.startsWith('diff --combined ')) {
      current = { kind: 'combined', lines: [line] }
      segments.push(current)
      continue
    }
    if (current) current.lines.push(line)
    else preamble.push(line)
  }

  if (segments.length === 0) {
    if (lines.some((line) => line.startsWith('@@@'))) {
      return { preamble: [], segments: [{ kind: 'combined', lines }] }
    }
    return {
      preamble: [],
      segments: splitFileSections(lines).map((section) => ({
        kind: 'short' as const,
        lines: section,
      })),
    }
  }

  const expanded: Segment[] = []
  for (const segment of segments) {
    if (segment.kind === 'combined') {
      expanded.push(segment)
      continue
    }
    for (const section of splitFileSections(segment.lines)) {
      expanded.push({ kind: segment.kind, lines: section })
    }
  }
  return { preamble, segments: expanded }
}

/**
 * 扫描文件段：把 hunk 内的说明/空行剥离，记录锚点；返回按原顺序的 items 和 clean diff。
 *
 * 空行有两种：真实 diff 的空上下文行（行首那个空格在复制/书写时被吃掉）和分隔用的空行。
 * 按片段头声明的行数判断——还缺行就当作上下文行补进去，行数已满足就仍当说明。
 * 手写片段头（`@@ 说明`）没有行数，空行一律当说明。
 */
function scanHunkSegment(lines: string[]): { items: Item[]; cleanLines: string[] } {
  const items: Item[] = []
  const cleanLines: string[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index] ?? ''
    const hunk = HUNK_RE.exec(line)
    const pseudo = !hunk && isPseudoHunkHeader(line)
    if (!hunk && !pseudo) {
      if (line.startsWith('#')) items.push(noteLine(line))
      else items.push(rawLine(line))
      cleanLines.push(line)
      index += 1
      continue
    }

    const hunkItem: HunkItem = { kind: 'hunk', header: line, content: [], notes: [] }
    cleanLines.push(line)
    index += 1
    let consumed = 0
    let oldRemaining = hunk ? Number(hunk[2] ?? 1) : 0
    let newRemaining = hunk ? Number(hunk[4] ?? 1) : 0

    while (index < lines.length) {
      const next = lines[index] ?? ''
      if (isHunkHeader(next)) break
      if (next === NO_NEWLINE) {
        hunkItem.content.push(next)
        cleanLines.push(next)
        index += 1
        continue
      }
      if (isMarker(next)) {
        // 计数不符的 marker 行也收进 hunk：渲染按声明行号，不因行数判失败。
        hunkItem.content.push(next)
        cleanLines.push(next)
        if (next.startsWith('+')) newRemaining -= 1
        else if (next.startsWith('-')) oldRemaining -= 1
        else {
          oldRemaining -= 1
          newRemaining -= 1
        }
        consumed += 1
        index += 1
        continue
      }
      if (next === '' && oldRemaining > 0 && newRemaining > 0) {
        // 还缺行：这是丢了行首空格的空上下文行
        hunkItem.content.push(' ')
        cleanLines.push(' ')
        oldRemaining -= 1
        newRemaining -= 1
        consumed += 1
        index += 1
        continue
      }
      // 空行（行数已满足）与无法识别的行：按说明处理，不消耗行数。
      hunkItem.notes.push({ anchor: consumed, raw: next })
      index += 1
    }

    items.push(hunkItem)
  }

  return { items, cleanLines }
}

function markerLine(raw: string, oldLine?: number, newLine?: number): DiffLine {
  const marker = raw[0]
  const kind: DiffLine['kind'] = marker === '+' ? 'added' : marker === '-' ? 'removed' : 'context'
  return {
    type: 'line',
    kind,
    raw,
    text: raw.slice(1),
    ...(oldLine !== undefined ? { oldLine } : {}),
    ...(newLine !== undefined ? { newLine } : {}),
  }
}

function buildHunkEntries(
  hunk: DiffHunk,
  patchLines: string[] | undefined,
  notes: Array<{ anchor: number; raw: string }>,
): Array<DiffLine | DiffNote> {
  const entries: Array<DiffLine | DiffNote> = []
  let oldLine = hunk.oldStart
  let newLine = hunk.newStart
  let contentIndex = 0

  const insertNotes = () => {
    for (const note of notes) {
      if (note.anchor === contentIndex) entries.push(noteLine(note.raw))
    }
  }

  insertNotes()
  for (const raw of patchLines ?? []) {
    if (raw === NO_NEWLINE) {
      entries.push({ type: 'line', kind: 'noNewline', raw, text: '' })
      continue
    }
    const marker = raw[0]
    if (marker === '+') {
      entries.push(markerLine(raw, undefined, newLine))
      newLine += 1
    } else if (marker === '-') {
      entries.push(markerLine(raw, oldLine, undefined))
      oldLine += 1
    } else {
      entries.push(markerLine(raw, oldLine, newLine))
      oldLine += 1
      newLine += 1
    }
    contentIndex += 1
    insertNotes()
  }
  // 锚点等于内容行总数的说明放在末尾。
  for (const note of notes) {
    if (note.anchor > contentIndex) entries.push(noteLine(note.raw))
  }
  return entries
}

function pathsFromRawHeaders(lines: string[]) {
  let oldPath: string | null = null
  let newPath: string | null = null
  for (const line of lines) {
    if (oldPath === null && line.startsWith('--- ')) {
      oldPath = stripPath(line.slice(4).trim().split('\t')[0] ?? '')
    } else if (newPath === null && line.startsWith('+++ ')) {
      newPath = stripPath(line.slice(4).trim().split('\t')[0] ?? '')
    } else if (oldPath === null && line.startsWith('rename from ')) {
      oldPath = line.slice('rename from '.length).trim()
    } else if (newPath === null && line.startsWith('rename to ')) {
      newPath = line.slice('rename to '.length).trim()
    } else if (oldPath === null && line.startsWith('copy from ')) {
      oldPath = line.slice('copy from '.length).trim()
    } else if (newPath === null && line.startsWith('copy to ')) {
      newPath = line.slice('copy to '.length).trim()
    }
  }
  if (oldPath === null && newPath === null) {
    const git = lines.find((line) => line.startsWith('diff --git '))
    const match = git ? /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(git) : null
    if (match) {
      oldPath = match[1] ?? null
      newPath = match[2] ?? null
    }
  }
  if (oldPath === null && newPath === null) {
    const binary = lines.find((line) => line.startsWith('Binary files '))
    const match = binary ? /^Binary files (.+) and (.+) differ$/.exec(binary) : null
    if (match) {
      oldPath = stripPath(match[1])
      newPath = stripPath(match[2])
    }
  }
  return { oldPath, newPath }
}

function fileMetaFromHeaders(
  lines: string[],
  patch: ReturnType<typeof parsePatch>[number] | undefined,
) {
  let oldMode: string | undefined
  let newMode: string | undefined
  let change: DiffFile['change'] = 'modified'
  let isBinary = false

  for (const line of lines) {
    if (line.startsWith('old mode ')) oldMode = line.slice('old mode '.length).trim()
    else if (line.startsWith('new mode ')) newMode = line.slice('new mode '.length).trim()
    else if (line.startsWith('new file mode ')) {
      newMode = line.slice('new file mode '.length).trim()
      change = 'added'
    } else if (line.startsWith('deleted file mode ')) {
      oldMode = line.slice('deleted file mode '.length).trim()
      change = 'deleted'
    } else if (line.startsWith('rename from ')) change = 'renamed'
    else if (line.startsWith('copy from ')) change = 'copied'
    else if (line.startsWith('Binary files ') || line === 'GIT binary patch') isBinary = true
  }

  const rawPaths = pathsFromRawHeaders(lines)
  let oldPath = patch ? stripPath(patch.oldFileName) : rawPaths.oldPath
  let newPath = patch ? stripPath(patch.newFileName) : rawPaths.newPath
  if (change === 'added') oldPath = null
  if (change === 'deleted') newPath = null
  if (change === 'modified' && oldPath && newPath && oldPath !== newPath) change = 'renamed'
  if (change === 'modified' && oldPath === null && newPath) change = 'added'
  if (change === 'modified' && oldPath && newPath === null) change = 'deleted'
  return { oldPath, newPath, change, isBinary, oldMode, newMode }
}

/**
 * 按片段内容构建（parsePatch 用不了时）：标准片段头按它声明的起始行号与范围渲染，不校验行数；
 * 手写片段头（`@@ 说明`）没有行号，不编造。
 */
function buildManualHunk(hunk: HunkItem): DiffHunk {
  const match = HUNK_RE.exec(hunk.header)
  const known = Boolean(match)
  const oldStart = Number(match?.[1] ?? 0)
  const oldCount = Number(match?.[2] ?? 1)
  const newStart = Number(match?.[3] ?? 0)
  const newCount = Number(match?.[4] ?? 1)
  const entries: Array<DiffLine | DiffNote> = []
  let oldLine = oldStart
  let newLine = newStart
  let contentIndex = 0
  const insertNotes = () => {
    for (const note of hunk.notes) {
      if (note.anchor === contentIndex) entries.push(noteLine(note.raw))
    }
  }
  insertNotes()
  for (const raw of hunk.content) {
    if (raw === NO_NEWLINE) {
      entries.push({ type: 'line', kind: 'noNewline', raw, text: '' })
      continue
    }
    const marker = raw[0]
    if (marker === '+') {
      entries.push(markerLine(raw, undefined, known ? newLine : undefined))
      newLine += 1
    } else if (marker === '-') {
      entries.push(markerLine(raw, known ? oldLine : undefined, undefined))
      oldLine += 1
    } else {
      entries.push(markerLine(raw, known ? oldLine : undefined, known ? newLine : undefined))
      oldLine += 1
      newLine += 1
    }
    contentIndex += 1
    insertNotes()
  }
  for (const note of hunk.notes) {
    if (note.anchor > contentIndex) entries.push(noteLine(note.raw))
  }
  return {
    type: 'hunk',
    header: rawLine(hunk.header),
    oldStart,
    oldCount,
    newStart,
    newCount,
    lineNumbersKnown: known,
    section: match ? (match[5] ?? '').trim() : hunk.header.replace(/^@@\s*/, '').trim(),
    entries,
  }
}

function buildHunkFile(lines: string[], items: Item[], cleanLines: string[]): DiffFile {
  let patch: ReturnType<typeof parsePatch>[number] | undefined
  try {
    patch = parsePatch(cleanLines.join('\n'))[0]
  } catch {
    patch = undefined
  }

  const hunkItems = items.filter((item): item is HunkItem => 'kind' in item && item.kind === 'hunk')
  const canUsePatch =
    patch !== undefined &&
    patch.hunks.length === hunkItems.length &&
    patch.hunks.every((hunk, index) => {
      const item = hunkItems[index]
      if (!item) return false
      const content = hunk.lines.filter((line) => line !== NO_NEWLINE)
      return content.length === item.content.length
    })

  // parsePatch 用不了就按内容构建：行数对不上也照内容渲染，不判失败。
  const manualHunks = !canUsePatch && hunkItems.length > 0 ? hunkItems.map(buildManualHunk) : []

  const meta = fileMetaFromHeaders(lines, canUsePatch ? patch : undefined)
  const blocks: DiffFile['blocks'] = []
  let hunkIndex = 0
  for (const item of items) {
    if ('kind' in item) {
      if (!canUsePatch) {
        const manualHunk = manualHunks[hunkIndex]
        if (manualHunk) blocks.push(manualHunk)
        hunkIndex += 1
        continue
      }
      const patchHunk = patch?.hunks[hunkIndex]
      const match = HUNK_RE.exec(item.header)
      const hunk: DiffHunk = {
        type: 'hunk',
        header: rawLine(item.header),
        oldStart: Number(match?.[1] ?? 0),
        oldCount: Number(match?.[2] ?? 1),
        newStart: Number(match?.[3] ?? 0),
        newCount: Number(match?.[4] ?? 1),
        lineNumbersKnown: true,
        section: (match?.[5] ?? '').trim(),
        entries: [],
      }
      hunk.entries = buildHunkEntries(hunk, patchHunk?.lines, item.notes)
      blocks.push(hunk)
      hunkIndex += 1
      continue
    }
    blocks.push(item)
  }

  return {
    oldPath: meta.oldPath,
    newPath: meta.newPath,
    change: meta.change,
    isBinary: meta.isBinary,
    blocks,
    ...(meta.oldMode ? { oldMode: meta.oldMode } : {}),
    ...(meta.newMode ? { newMode: meta.newMode } : {}),
  }
}

function buildShortFile(lines: string[]): DiffFile {
  const blocks: DiffFile['blocks'] = []
  let oldPath: string | null = null
  let newPath: string | null = null
  let change: DiffFile['change'] = 'unknown'
  let contentStarted = false
  let sawDiffLine = false

  if (lines.length >= 2 && lines[0]?.startsWith('--- ') && lines[1]?.startsWith('+++ ')) {
    oldPath = parseShortPath(lines[0], '--- ')
    newPath = parseShortPath(lines[1], '+++ ')
    if (oldPath && newPath) change = 'modified'
    else if (!oldPath && newPath) change = 'added'
    else if (oldPath && !newPath) change = 'deleted'
  }

  for (const line of lines) {
    if (!contentStarted && (line.startsWith('--- ') || line.startsWith('+++ '))) {
      blocks.push(rawLine(line))
      continue
    }
    if (line.startsWith('#')) {
      blocks.push(noteLine(line))
      continue
    }
    if (isMarker(line)) {
      contentStarted = true
      sawDiffLine = true
      blocks.push(markerLine(line))
      continue
    }
    blocks.push(rawLine(line))
  }

  return {
    oldPath,
    newPath,
    change: change === 'unknown' && sawDiffLine ? 'unknown' : change,
    isBinary: false,
    blocks,
  }
}

function buildCombinedFile(lines: string[]): DiffFile {
  let oldPath: string | null = null
  let newPath: string | null = null
  const blocks: DiffFile['blocks'] = lines.map(rawLine)
  for (const line of lines) {
    if (!oldPath && line.startsWith('--- ')) oldPath = stripPath(line.slice(4).trim())
    if (!newPath && line.startsWith('+++ ')) newPath = stripPath(line.slice(4).trim())
  }
  return {
    oldPath,
    newPath,
    change: 'modified',
    isBinary: false,
    blocks,
  }
}

function collectRuns(blocks: DiffFile['blocks']): DiffLine[][] {
  const runs: DiffLine[][] = []
  let run: DiffLine[] = []
  const flush = () => {
    if (run.length) {
      runs.push(run)
      run = []
    }
  }
  for (const block of blocks) {
    if (block.type === 'hunk') {
      flush()
      runs.push(...collectRuns(block.entries))
      continue
    }
    if (block.type === 'line') {
      if (block.kind === 'removed' || block.kind === 'added') run.push(block)
      else flush()
      continue
    }
    if (block.type === 'note') continue
    flush()
  }
  flush()
  return runs
}

function countLines(value: string): number {
  if (!value) return 0
  const lines = value.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.length
}

function splitSegmentsByLine(segments: DiffSegment[], lineCount: number): DiffSegment[][] {
  const lines: DiffSegment[][] = [[]]
  for (const segment of segments) {
    const parts = segment.text.split('\n')
    parts.forEach((part, index) => {
      if (index > 0) lines.push([])
      lines[lines.length - 1]?.push({ text: part, changed: segment.changed })
    })
  }
  if (lines.length === lineCount + 1) {
    const last = lines[lines.length - 1]
    if (last?.length === 1 && last[0]?.text === '') lines.pop()
  }
  return lines.length === lineCount ? lines : []
}

function wordSegments(oldText: string, newText: string, deadline: number) {
  const remaining = Math.ceil(deadline - performance.now())
  if (remaining <= 0) return null
  const oldTokens = tokenize(oldText)
  const newTokens = tokenize(newText)
  if (oldTokens && newTokens) {
    const parts = diffArrays(oldTokens, newTokens, { timeout: remaining })
    if (!parts) return null
    const oldSegments: DiffSegment[] = []
    const newSegments: DiffSegment[] = []
    for (const part of parts) {
      const text = part.value.join('')
      if (!part.added) oldSegments.push({ text, changed: Boolean(part.removed) })
      if (!part.removed) newSegments.push({ text, changed: Boolean(part.added) })
    }
    return { old: oldSegments, new: newSegments }
  }
  const parts = diffWordsWithSpace(oldText, newText, { timeout: remaining })
  if (!parts) return null
  return {
    old: parts
      .filter((part) => !part.added)
      .map((part) => ({ text: part.value, changed: Boolean(part.removed) })),
    new: parts
      .filter((part) => !part.removed)
      .map((part) => ({ text: part.value, changed: Boolean(part.added) })),
  }
}

function markRuns(runs: DiffLine[][], deadline: number): void {
  for (const run of runs) {
    if (performance.now() >= deadline) return
    const removed = run.filter((line) => line.kind === 'removed')
    const added = run.filter((line) => line.kind === 'added')
    if (removed.length === 0 && added.length === 0) continue
    if (removed.length === 0 || added.length === 0) {
      for (const line of run) line.segments = [{ text: line.text, changed: true }]
      continue
    }
    const oldText = removed.map((line) => line.text).join('\n')
    const newText = added.map((line) => line.text).join('\n')
    const remaining = Math.ceil(deadline - performance.now())
    if (remaining <= 0) return
    const parts = diffLines(oldText, newText, { timeout: remaining })
    if (!parts) return
    let oldIndex = 0
    let newIndex = 0
    let removedBlock: string[] = []
    let addedBlock: string[] = []
    let removedCount = 0
    let addedCount = 0

    const flush = () => {
      if (removedCount === 0 && addedCount === 0) return
      if (removedCount === 0 || addedCount === 0) {
        const target = removedCount === 0 ? added : removed
        const start = removedCount === 0 ? newIndex : oldIndex
        const count = removedCount === 0 ? addedCount : removedCount
        for (let index = 0; index < count; index += 1) {
          const line = target[start + index]
          if (line) line.segments = [{ text: line.text, changed: true }]
        }
        oldIndex += removedCount
        newIndex += addedCount
        removedBlock = []
        addedBlock = []
        removedCount = 0
        addedCount = 0
        return
      }
      const segments = wordSegments(removedBlock.join(''), addedBlock.join(''), deadline)
      if (!segments) return
      const oldLines = splitSegmentsByLine(segments.old, removedCount)
      const newLines = splitSegmentsByLine(segments.new, addedCount)
      for (let index = 0; index < removedCount; index += 1) {
        const line = removed[oldIndex + index]
        const lineSegments = oldLines[index]
        if (
          line &&
          lineSegments?.length &&
          lineSegments.map((part) => part.text).join('') === line.text
        ) {
          line.segments = lineSegments
        }
      }
      for (let index = 0; index < addedCount; index += 1) {
        const line = added[newIndex + index]
        const lineSegments = newLines[index]
        if (
          line &&
          lineSegments?.length &&
          lineSegments.map((part) => part.text).join('') === line.text
        ) {
          line.segments = lineSegments
        }
      }
      oldIndex += removedCount
      newIndex += addedCount
      removedBlock = []
      addedBlock = []
      removedCount = 0
      addedCount = 0
    }

    for (const part of parts) {
      if (part.removed) {
        removedBlock.push(part.value)
        removedCount += part.count ?? countLines(part.value)
        continue
      }
      if (part.added) {
        addedBlock.push(part.value)
        addedCount += part.count ?? countLines(part.value)
        continue
      }
      flush()
    }
    flush()
  }
}

function attachSegments(file: DiffFile, deadline: number): void {
  markRuns(collectRuns(file.blocks), deadline)
}

export function parseDiffDocument(source: string): DiffDocument {
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const raw = lines.join('\n')

  if (lines.length === 0) {
    return { raw, preamble: [], files: [], degraded: 'none' }
  }

  const { preamble, segments } = splitSegments(lines)
  const document: DiffDocument = {
    raw,
    preamble: preamble.map((line) => (line.startsWith('#') ? noteLine(line) : rawLine(line))),
    files: [],
    degraded: 'none',
  }
  const deadline = performance.now() + INTRA_LINE_DIFF_BUDGET_MS

  for (const segment of segments) {
    if (segment.kind === 'combined') {
      document.files.push(buildCombinedFile(segment.lines))
      document.degraded = 'combined'
      continue
    }
    if (segment.kind === 'git' || segment.lines.some(isHunkHeader)) {
      const { items, cleanLines } = scanHunkSegment(segment.lines)
      const file = buildHunkFile(segment.lines, items, cleanLines)
      document.files.push(file)
      attachSegments(file, deadline)
      continue
    }
    const file = buildShortFile(segment.lines)
    document.files.push(file)
    attachSegments(file, deadline)
  }

  return document
}
