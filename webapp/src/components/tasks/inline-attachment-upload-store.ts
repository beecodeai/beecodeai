/**
 * 内联附件的上传登记表（模块级、只在内存）。
 *
 * 为什么要有它：上传占位只活在编辑器实例里，编辑器一卸载占位就没了；草稿正文（Markdown）
 * 只记录已就绪的附件。登记表按草稿键分组持有「上传中 / 失败 / 待接走」的条目与 File，
 * 编辑器卸载后上传继续，回来时按 anchor（文档坐标）把占位插回原位置。
 *
 * 约定：
 * - ready 条目只在这里等编辑器接走，接走（更新节点 attrs）即删；登记表从不写草稿，
 *   所以不会出现「节点一份 + 草稿 Markdown 一份」。
 * - anchor 由编辑器的对账插件在每次文档事务后重算写回，这里只负责存。
 * - 进度只写 loaded 并通知详情层，不碰节点 attrs，避免整棵编辑器重渲染。
 * - persist=false（编辑任务页）：卸载即 abort 并清空该组，回来不恢复。
 * - 只在内存，刷新即失效。
 */
import { toast } from 'sonner'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client.js'

export type InlineUploadStatus = 'uploading' | 'failed' | 'ready'

export interface InlineUploadEntry {
  /** 节点 attrs.key，同组内唯一 */
  key: string
  /** 同组单调递增：同一 anchor 的多个条目按它排先后 */
  seq: number
  /** 占位之前的内容长度（文档坐标：文字字符 + 每个内联节点算 1）；-1 表示还没插进文档 */
  anchor: number
  name: string
  type: 'image' | 'file'
  /** 本地缩略图 data URL，不落盘、不写进 Markdown */
  preview: string | null
  loaded: number
  size: number
  status: InlineUploadStatus
  /** mention://attachment/<id>；就绪后才有 */
  src: string | null
  /** 原始错误文案（不替用户判断原因） */
  error?: string
  /** 就绪后释放 */
  file: File | null
  /** 上传请求是否已经发出（登记表内部用，不进节点） */
  started?: boolean
  /** 是否已经允许开始上传（压缩完成、重试后才置位；保证先压后传） */
  requested?: boolean
}

export interface InlineUploadSnapshot {
  entries: InlineUploadEntry[]
  uploading: number
  failed: number
}

/** 编辑器能提供的最小接口：插占位 / 改节点 / 删节点 */
export interface InlineUploadEditorBinding {
  insertPlaceholders: (entries: InlineUploadEntry[], options: { atAnchor: number }) => void
  updateAttachment: (key: string, patch: Record<string, unknown>) => void
  removeAttachment: (key: string) => void
}

interface InlineUploadGroup {
  key: string
  persist: boolean
  taskId: number | undefined
  seq: number
  running: number
  entries: InlineUploadEntry[]
  controllers: Map<string, AbortController>
  editor: InlineUploadEditorBinding | null
  listeners: Set<() => void>
}

const groups = new Map<string, InlineUploadGroup>()

function getGroup(key: string): InlineUploadGroup | undefined {
  return groups.get(key)
}

function ensureGroup(
  key: string,
  options: { persist: boolean; taskId?: number },
): InlineUploadGroup {
  const existing = groups.get(key)
  if (existing) {
    existing.persist = options.persist
    if (options.taskId !== undefined) existing.taskId = options.taskId
    return existing
  }
  const group: InlineUploadGroup = {
    key,
    persist: options.persist,
    taskId: options.taskId,
    seq: 0,
    running: 0,
    entries: [],
    controllers: new Map(),
    editor: null,
    listeners: new Set(),
  }
  groups.set(key, group)
  return group
}

function emit(group: InlineUploadGroup): void {
  for (const listener of group.listeners) listener()
}

function findEntry(group: InlineUploadGroup, key: string): InlineUploadEntry | undefined {
  return group.entries.find((entry) => entry.key === key)
}

function dropEntry(group: InlineUploadGroup, key: string): void {
  group.controllers.get(key)?.abort()
  group.controllers.delete(key)
  group.entries = group.entries.filter((entry) => entry.key !== key)
}

export function subscribeInlineGroup(key: string, listener: () => void): () => void {
  const group = getGroup(key)
  // 分组已经被清理（发送成功 / 编辑页卸载）：没有可订的东西
  if (!group) return () => undefined
  group.listeners.add(listener)
  return () => group.listeners.delete(listener)
}

export function readInlineGroup(key: string): InlineUploadSnapshot {
  const group = getGroup(key)
  if (!group) return { entries: [], uploading: 0, failed: 0 }
  let uploading = 0
  let failed = 0
  for (const entry of group.entries) {
    if (entry.status === 'uploading') uploading += 1
    if (entry.status === 'failed') failed += 1
  }
  return { entries: group.entries, uploading, failed }
}

export function hasInlineEntry(key: string, entryKey: string): boolean {
  const group = getGroup(key)
  return group ? Boolean(findEntry(group, entryKey)) : false
}

/** 取分组（详情层 / 插入失败项的重试要用 taskId 上传） */
export function prepareInlineGroup(
  key: string,
  options: { persist: boolean; taskId?: number },
): void {
  ensureGroup(key, options)
}

/** 编辑器挂载：按 (anchor 升序, seq 升序) 把条目插回原位置，再应用状态。 */
export function bindInlineEditor(key: string, binding: InlineUploadEditorBinding): () => void {
  const group = getGroup(key)
  // 分组还没建（或已被清理）：没有可恢复的条目
  if (!group) return () => undefined
  group.editor = binding

  // anchor 还没写回（-1）的条目按末尾恢复：宁可落在末尾，也不能丢
  const anchorOf = (entry: InlineUploadEntry) =>
    entry.anchor >= 0 ? entry.anchor : Number.MAX_SAFE_INTEGER
  const pending = [...group.entries].sort((a, b) =>
    anchorOf(a) === anchorOf(b) ? a.seq - b.seq : anchorOf(a) - anchorOf(b),
  )

  for (const entry of pending) {
    // 插入即带当前状态：ready 的直接进正文，uploading / failed 的显示占位
    binding.insertPlaceholders([entry], { atAnchor: anchorOf(entry) })
    if (entry.status === 'ready' && entry.src) {
      // 接走：节点已经拿到 src，条目从这里删除
      binding.updateAttachment(entry.key, {
        status: 'ready',
        src: entry.src,
        name: entry.name,
        preview: entry.preview,
      })
      dropEntry(group, entry.key)
    }
  }
  if (pending.length > 0) emit(group)

  return () => {
    if (group.editor === binding) group.editor = null
  }
}

/**
 * 补插文档里还没有的条目（编辑器重新挂载、正文异步到位后内容被重设时会用到）。
 * 只插缺的，已经在文档里的不重复插；ready 的插完立刻接走。
 */
export function restoreMissingInlineEntries(
  key: string,
  binding: InlineUploadEditorBinding,
  isPresent: (entryKey: string) => boolean,
): void {
  const group = getGroup(key)
  if (!group) return
  const anchorOf = (entry: InlineUploadEntry) =>
    entry.anchor >= 0 ? entry.anchor : Number.MAX_SAFE_INTEGER
  const missing = group.entries
    .filter((entry) => !isPresent(entry.key))
    .sort((a, b) => (anchorOf(a) === anchorOf(b) ? a.seq - b.seq : anchorOf(a) - anchorOf(b)))
  for (const entry of missing) {
    binding.insertPlaceholders([entry], { atAnchor: anchorOf(entry) })
    if (entry.status === 'ready' && entry.src) {
      binding.updateAttachment(entry.key, {
        status: 'ready',
        src: entry.src,
        name: entry.name,
        preview: entry.preview,
      })
      dropEntry(group, entry.key)
    }
  }
  if (missing.length > 0) emit(group)
}

/** 新登记一项（还没插进文档，anchor=-1；插进去后由对账插件写回 anchor） */
export function registerInlineUpload(
  key: string,
  item: { name: string; type: 'image' | 'file'; file: File | null; preview?: string | null },
): InlineUploadEntry {
  const group = ensureGroup(key, { persist: true })
  group.seq += 1
  const entry: InlineUploadEntry = {
    key: item.file ? `inline-${Date.now()}-${group.seq}` : `inline-anon-${Date.now()}-${group.seq}`,
    seq: group.seq,
    anchor: -1,
    name: item.name,
    type: item.type,
    preview: item.preview ?? null,
    loaded: 0,
    size: item.file?.size ?? 0,
    status: 'uploading',
    src: null,
    file: item.file,
  }
  group.entries.push(entry)
  emit(group)
  return entry
}

/** 直接登记一条已就绪的条目（标注图这类先传完再插的） */
export function registerReadyInlineUpload(
  key: string,
  item: {
    name: string
    type: 'image' | 'file'
    src: string
    preview?: string | null
    size?: number
  },
): InlineUploadEntry {
  const entry = registerInlineUpload(key, {
    name: item.name,
    type: item.type,
    file: null,
    preview: item.preview ?? null,
  })
  entry.status = 'ready'
  entry.src = item.src
  entry.size = item.size ?? 0
  return entry
}

/** 对账插件每次事务后写回 anchor（只认还在登记表里的 key） */
export function setInlineAnchor(key: string, entryKey: string, anchor: number): void {
  const group = getGroup(key)
  const entry = group ? findEntry(group, entryKey) : undefined
  if (!entry) return
  entry.anchor = anchor
}

/** 节点被退格 / 清空：中止请求并释放 File，不再管节点 */
export function dropInlineEntry(key: string, entryKey: string): void {
  const group = getGroup(key)
  if (!group) return
  const entry = findEntry(group, entryKey)
  if (!entry) return
  dropEntry(group, entryKey)
  emit(group)
}

/** 详情层「移除」：从登记表删掉，并把节点一起删掉 */
export function removeInlineEntry(key: string, entryKey: string): void {
  const group = getGroup(key)
  if (!group) return
  dropEntry(group, entryKey)
  group.editor?.removeAttachment(entryKey)
  emit(group)
}

/** 详情层「取消上传」：中止请求 + 删节点，立刻解除阻塞 */
export function cancelInlineUpload(key: string, entryKey: string): void {
  removeInlineEntry(key, entryKey)
}

/** 标注替换成功：原图那条从此作废（晚到的结果不能再回写节点） */
export function supersedeInlineEntry(key: string, entryKey: string): void {
  const group = getGroup(key)
  if (!group) return
  dropEntry(group, entryKey)
  emit(group)
}

/** 详情层「重新上传」 */
export function retryInlineUpload(key: string, entryKey: string): void {
  const group = getGroup(key)
  const entry = group ? findEntry(group, entryKey) : undefined
  if (!group || !entry?.file) return
  group.controllers.get(entryKey)?.abort()
  group.controllers.delete(entryKey)
  entry.status = 'uploading'
  entry.loaded = 0
  entry.error = undefined
  entry.started = false
  entry.requested = true
  emit(group)
  group.editor?.updateAttachment(entryKey, { status: 'uploading', src: null })
  pump(group)
}

/** 允许某项开始上传（压缩完成 / 重试后调用）；不传 entryKey 时放行该组里所有待传项 */
export function startInlineUpload(key: string, entryKey?: string): void {
  const group = getGroup(key)
  if (!group) return
  if (entryKey === undefined) {
    for (const entry of group.entries) entry.requested = true
  } else {
    const entry = findEntry(group, entryKey)
    if (!entry) return
    entry.requested = true
  }
  pump(group)
}

/** 缩略图读完：写回条目（回来恢复时还要用），节点那边由调用方更新 */
export function setInlinePreview(key: string, entryKey: string, preview: string): void {
  const group = getGroup(key)
  const entry = group ? findEntry(group, entryKey) : undefined
  if (!entry) return
  entry.preview = preview
}

/** 压缩后换了文件：条目里的 File / 名字 / 大小一起换，上传用的就是压缩后的那份 */
export function setInlineFile(key: string, entryKey: string, file: File): void {
  const group = getGroup(key)
  const entry = group ? findEntry(group, entryKey) : undefined
  if (!entry) return
  entry.file = file
  entry.name = file.name
  entry.size = file.size
}

function pump(group: InlineUploadGroup): void {
  while (group.running < 2) {
    const next = group.entries.find(
      (entry) => entry.status === 'uploading' && entry.requested && !entry.started && entry.file,
    )
    if (!next) return
    next.started = true
    void runUpload(group, next)
  }
}

async function runUpload(group: InlineUploadGroup, entry: InlineUploadEntry): Promise<void> {
  const client = getClient()
  const file = entry.file
  if (!client || !file) {
    // 服务没就绪 / File 已经释放：不做静默残留，直接摘掉这一项
    console.error('[内联附件] 上传未开始', {
      key: entry.key,
      reason: !client ? 'client-missing' : 'file-missing',
    })
    dropEntry(group, entry.key)
    group.editor?.removeAttachment(entry.key)
    emit(group)
    return
  }
  const controller = new AbortController()
  group.controllers.set(entry.key, controller)
  group.running += 1
  try {
    const result = await client.attachment.upload({
      ...(group.taskId ? { taskId: group.taskId } : {}),
      file,
      signal: controller.signal,
      onProgress: (loaded) => {
        if (findEntry(group, entry.key) !== entry) return
        entry.loaded = loaded
        emit(group)
      },
    })
    // 已经被标注图替换 / 被移除：晚到的结果作废
    if (findEntry(group, entry.key) !== entry) return
    entry.status = 'ready'
    entry.src = result.attachmentRef
    entry.name = result.filename
    entry.loaded = result.sizeBytes
    entry.size = result.sizeBytes
    entry.file = null
    const editor = group.editor
    if (editor) {
      // 接走：节点转正，条目从这里删除
      editor.updateAttachment(entry.key, {
        status: 'ready',
        src: entry.src,
        name: entry.name,
        preview: entry.preview,
      })
      dropEntry(group, entry.key)
    }
    emit(group)
  } catch (err) {
    if (findEntry(group, entry.key) !== entry) return
    if (controller.signal.aborted) {
      dropEntry(group, entry.key)
      emit(group)
      return
    }
    // 只读账号由全局弹窗提示：不留失败占位，也不重复 toast
    if ((err as { code?: string }).code === 'ReadOnlyAccount') {
      console.error('[内联附件] 上传被拒绝（只读账号）:', err)
      dropEntry(group, entry.key)
      group.editor?.removeAttachment(entry.key)
      emit(group)
      return
    }
    console.error('[内联附件] 上传失败:', err)
    entry.status = 'failed'
    entry.error = errorText(err)
    entry.started = false
    if (group.editor) {
      group.editor.updateAttachment(entry.key, { status: 'failed' })
      // 用户正对着这个输入区：除了红卡，再给一句明确提示（离开页面时不打扰，回来看到的是红卡）
      toast.error(`${entry.name} 上传失败`)
    }
    emit(group)
  } finally {
    group.running -= 1
    group.controllers.delete(entry.key)
    pump(group)
  }
}

/** 清空一组（发送成功 / 丢弃草稿 / 编辑页卸载）：abort 在途请求并删节点外的一切 */
export function clearInlineGroup(key: string): void {
  const group = getGroup(key)
  if (!group) return
  for (const controller of group.controllers.values()) controller.abort()
  group.controllers.clear()
  group.entries = []
  group.running = 0
  emit(group)
}

/** 编辑器卸载：persist=false 的分组直接清空；persist=true 的保留条目等回来恢复 */
export function releaseInlineGroupEditor(key: string): void {
  const group = getGroup(key)
  if (!group) return
  group.editor = null
  if (!group.persist) clearInlineGroup(key)
}

/** 仅测试用：清掉全部登记表（含在途请求），避免用例之间互相漏状态 */
export function resetInlineUploadsForTest(): void {
  for (const key of [...groups.keys()]) {
    for (const controller of groups.get(key)?.controllers.values() ?? []) controller.abort()
    groups.delete(key)
  }
}

/** 丢弃一组（连监听一起清掉），账号 / 任务切换后用 */
export function disposeInlineGroup(key: string): void {
  const group = getGroup(key)
  if (!group) return
  clearInlineGroup(key)
  groups.delete(key)
}
