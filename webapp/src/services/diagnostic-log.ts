/**
 * 诊断日志存储 sink（任务 #43782 可观测性 PR2）
 *
 * - console hook（app-diagnostics）通过 recordLine() 写入一条已格式化的行；
 * - native（Capacitor）：写 Directory.Data 下 diagnostics/app.log，单文件 2MB，
 *   满则轮转为 app.<timestamp>.log，保留最近 5 个文件（总上限 10MB）；
 * - Web：只维护内存数组，按字节淘汰最旧，上限 2MB，不落盘；
 * - 写盘走最小串行写队列（Promise 链）+ 500ms/50 行缓冲，recordLine 不阻塞调用方。
 *
 * 本模块自身的错误一律使用模块加载时捕获的原始 console 方法输出，
 * 不经过 console hook，避免递归。
 */

import { buildId } from '@/lib/build-id'
import { getServerUrl } from '@/services/server-url'
import { isCapacitor } from '@/utils/platform'

// ─── 常量 ────────────────────────────────────────────────────────────────

/** native 单文件上限：2MB。 */
export const NATIVE_FILE_CAP_BYTES = 2 * 1024 * 1024
/** native 保留文件数（含当前 app.log）。 */
export const MAX_RETAINED_FILES = 5
/** native 总上限：5 × 2MB = 10MB。 */
export const NATIVE_TOTAL_CAP_BYTES = NATIVE_FILE_CAP_BYTES * MAX_RETAINED_FILES
/** Web 内存上限：2MB。 */
export const WEB_CAP_BYTES = 2 * 1024 * 1024

const LOG_DIR = 'diagnostics'
const CURRENT_FILE = 'app.log'
const ROTATION_RE = /^app\.(\d+)\.log$/
const FLUSH_INTERVAL_MS = 500
const FLUSH_LINE_THRESHOLD = 50

/** 模块加载时捕获的原始方法：sink 内部写日志时不触发 console hook。 */
const originalConsole = {
  error: console.error.bind(console),
  warn: console.warn.bind(console),
}

// ─── 类型 ────────────────────────────────────────────────────────────────

export type ConsoleLevel = 'debug' | 'info' | 'warn' | 'error'

export interface DiagnosticFileInfo {
  name: string
  size: number
}

/** 可注入的存储后端：native 由 Capacitor Filesystem 实现，测试可注入内存实现。 */
export interface DiagnosticStorage {
  list(): Promise<DiagnosticFileInfo[]>
  read(name: string): Promise<string>
  append(name: string, data: string): Promise<void>
  write(name: string, data: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  delete(name: string): Promise<void>
}

export interface DiagnosticSummary {
  count: number
  oldest: string | null
  newest: string | null
  bytes: number
  capBytes: number
  available: boolean
}

export interface DiagnosticLogOptions {
  native: boolean
  storage?: DiagnosticStorage
}

// ─── 纯函数（可单测） ─────────────────────────────────────────────────────

const textEncoder = new TextEncoder()

function utf8Bytes(value: string): number {
  return textEncoder.encode(value).length
}

/** 换行转义为字面 \n，保证一条日志占一行。 */
export function escapeNewlines(value: string): string {
  return value.replace(/\r\n|\r|\n/g, '\\n')
}

/** SDK 行判断：首参是字符串、以 [ 开头且包含 "] [sdk:"。 */
export function isSdkLine(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('[') && value.includes('] [sdk:')
}

function stringifyArg(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack ?? value.message
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    // 循环引用等序列化失败时退回 String，保证不抛错、不阻断后续日志。
    return String(value)
  }
}

/**
 * 将一次 console 调用格式化为一条日志行。
 * - SDK 行（ConsoleLogger 输出）原样透传；
 * - 其它调用包成 [ISO] [app:<level>] <args 空格连接>。
 */
export function formatLogLine(level: ConsoleLevel, args: unknown[]): string {
  if (isSdkLine(args[0])) return escapeNewlines(args.map(stringifyArg).join(' '))
  const message = args.map(stringifyArg).join(' ')
  return escapeNewlines(`[${new Date().toISOString()}] [app:${level}] ${message}`)
}

/** 非 console 来源（window.onerror / ErrorBoundary 等）的错误行。 */
export function formatErrorLine(type: string, error: unknown, componentStack?: string): string {
  const parts = [type]
  if (error instanceof Error) {
    parts.push(error.message)
    if (error.stack) parts.push(error.stack)
  } else {
    parts.push(String(error))
  }
  // 生产包的 stack 是压缩后的，看不出是哪个组件；componentStack 才是能定位到组件的那一份。
  // 必须落盘：进程被杀后内存里的诊断就没了，现场只剩这行日志。
  if (componentStack) parts.push(`componentStack: ${componentStack}`)
  const message = parts.join(' ')
  return escapeNewlines(`[${new Date().toISOString()}] [app:error] ${message}`)
}

function rotationStamp(name: string): number | null {
  const match = ROTATION_RE.exec(name)
  return match ? Number(match[1]) : null
}

/** 保留文件按「最旧 → 最新」排序：轮转文件按时间戳升序，当前 app.log 最后。 */
function orderLogFiles(files: DiagnosticFileInfo[]): DiagnosticFileInfo[] {
  const rotations: Array<{ file: DiagnosticFileInfo; stamp: number }> = []
  let current: DiagnosticFileInfo | null = null
  for (const file of files) {
    if (file.name === CURRENT_FILE) {
      current = file
      continue
    }
    const stamp = rotationStamp(file.name)
    if (stamp !== null) rotations.push({ file, stamp })
  }
  rotations.sort((a, b) => a.stamp - b.stamp)
  const ordered = rotations.map((rotation) => rotation.file)
  if (current) ordered.push(current)
  return ordered
}

function splitLines(data: string): string[] {
  if (!data) return []
  const lines = data.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** 从行首 [ISO] 解析时间戳。 */
function parseTimestamp(line: string | undefined): string | null {
  if (!line) return null
  const match = /^\[([^\]]+)\]/.exec(line)
  return match ? match[1] : null
}

// ─── Capacitor Filesystem 存储实现 ────────────────────────────────────────

class CapacitorStorage implements DiagnosticStorage {
  /**
   * 首次访问前确保诊断目录存在，避免目录不存在时 readdir 报 OS-PLUG-FILE-0008 并落 [app:error]。
   * 用 `writeFile(recursive)` 幂等创建：目录不存在时创建、已存在时覆盖，不会抛错；
   * `mkdir` 在目录已存在时会报 OS-PLUG-FILE-0010，插件同样会落 [app:error]。
   * 目录清单只认 app.log / app.<stamp>.log，`.keep` 不参与汇总与轮转。
   */
  private dirReady = false

  private async fs() {
    return await import('@capacitor/filesystem')
  }

  private async ensureDir(): Promise<void> {
    if (this.dirReady) return
    const { Directory, Encoding, Filesystem } = await this.fs()
    try {
      await Filesystem.writeFile({
        directory: Directory.Data,
        path: `${LOG_DIR}/.keep`,
        data: '',
        encoding: Encoding.UTF8,
        recursive: true,
      })
    } catch {
      // 创建失败仍继续：后续 readdir/append 会按正常错误路径处理。
    }
    this.dirReady = true
  }

  async list(): Promise<DiagnosticFileInfo[]> {
    await this.ensureDir()
    const { Directory, Filesystem } = await this.fs()
    try {
      const result = await Filesystem.readdir({ directory: Directory.Data, path: LOG_DIR })
      return result.files
        .filter((file) => file.type !== 'directory')
        .map((file) => ({ name: file.name, size: file.size ?? 0 }))
    } catch {
      // 目录被外部删除等情况下视为空列表。
      return []
    }
  }

  async read(name: string): Promise<string> {
    const { Directory, Encoding, Filesystem } = await this.fs()
    const result = await Filesystem.readFile({
      directory: Directory.Data,
      path: `${LOG_DIR}/${name}`,
      encoding: Encoding.UTF8,
    })
    return typeof result.data === 'string' ? result.data : await result.data.text()
  }

  async append(name: string, data: string): Promise<void> {
    const { Directory, Encoding, Filesystem } = await this.fs()
    await Filesystem.appendFile({
      directory: Directory.Data,
      path: `${LOG_DIR}/${name}`,
      data,
      encoding: Encoding.UTF8,
    })
  }

  async write(name: string, data: string): Promise<void> {
    const { Directory, Encoding, Filesystem } = await this.fs()
    await Filesystem.writeFile({
      directory: Directory.Data,
      path: `${LOG_DIR}/${name}`,
      data,
      encoding: Encoding.UTF8,
      recursive: true,
    })
  }

  async rename(from: string, to: string): Promise<void> {
    const { Directory, Filesystem } = await this.fs()
    await Filesystem.rename({
      directory: Directory.Data,
      from: `${LOG_DIR}/${from}`,
      to: `${LOG_DIR}/${to}`,
    })
  }

  async delete(name: string): Promise<void> {
    const { Directory, Filesystem } = await this.fs()
    await Filesystem.deleteFile({ directory: Directory.Data, path: `${LOG_DIR}/${name}` })
  }
}

// ─── Header ──────────────────────────────────────────────────────────────

async function resolvePlatform(): Promise<string> {
  try {
    const { Capacitor } = await import('@capacitor/core')
    return Capacitor.getPlatform()
  } catch {
    // 非 Capacitor 环境退化为 web。
    return 'web'
  }
}

async function resolveAppInfo(): Promise<{ version: string; build: string }> {
  try {
    const { App } = await import('@capacitor/app')
    const info = await App.getInfo()
    return { version: info.version ?? '', build: info.build ?? '' }
  } catch {
    // Web / 插件不可用时留空，不阻断导出。
    return { version: '', build: '' }
  }
}

function resolveTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function resolveScreen(): { width: number; height: number } {
  if (typeof window === 'undefined' || !window.screen) return { width: 0, height: 0 }
  return { width: window.screen.width, height: window.screen.height }
}

/** 构造导出 header：不含 token / credential / 任务内容。 */
export async function buildExportHeader(): Promise<string> {
  const [platform, appInfo] = await Promise.all([resolvePlatform(), resolveAppInfo()])
  const server = getServerUrl() ?? 'unknown'
  const fallback = (value: string): string => (value === '' ? 'unknown' : value)
  const { width, height } = resolveScreen()
  const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio
  const userAgent = typeof navigator === 'undefined' ? 'unknown' : navigator.userAgent
  const language = typeof navigator === 'undefined' ? 'unknown' : navigator.language
  return [
    '===== 艺爪编程诊断日志 =====',
    `APP      buildId=${buildId ?? 'unknown'} version=${fallback(appInfo.version)} build=${fallback(appInfo.build)} platform=${platform}`,
    `SERVER   ${server}`,
    `DEVICE   ua=${userAgent} screen=${width}x${height}@${dpr} lang=${language} tz=${resolveTimeZone()}`,
    `EXPORTED ${new Date().toISOString()}`,
    '==============================',
    '',
  ].join('\n')
}

// ─── DiagnosticLog ───────────────────────────────────────────────────────

export class DiagnosticLog {
  private readonly native: boolean
  private readonly storage: DiagnosticStorage | null
  private readonly capBytes: number

  private memory: string[] = []
  private memoryBytes = 0

  private pending: string[] = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private chain: Promise<void> = Promise.resolve()

  private currentFileBytes: number | null = null
  private currentFileExists = false
  private available = true

  constructor(options: DiagnosticLogOptions) {
    this.native = options.native
    this.storage = options.storage ?? (options.native ? new CapacitorStorage() : null)
    this.capBytes = options.native ? NATIVE_TOTAL_CAP_BYTES : WEB_CAP_BYTES
  }

  /** 记录一条已格式化的日志行。不阻塞调用方。 */
  recordLine(line: string): void {
    if (!line) return
    const normalized = escapeNewlines(line)
    if (!this.native) {
      this.memory.push(normalized)
      this.memoryBytes += utf8Bytes(normalized) + 1
      this.evictMemory()
      return
    }
    this.pending.push(normalized)
    if (this.pending.length >= FLUSH_LINE_THRESHOLD) {
      void this.flush()
      return
    }
    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        void this.flush()
      }, FLUSH_INTERVAL_MS)
    }
  }

  /** 将缓冲写入存储。串行队列保证写入顺序。 */
  flush(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!this.native || this.pending.length === 0) return this.chain
    const batch = this.pending
    this.pending = []
    const run = this.chain.then(() => this.appendNative(batch))
    this.chain = run.catch((error: unknown) => {
      this.available = false
      originalConsole.error('[diagnostic-log] flush failed:', error)
    })
    return this.chain
  }

  async getSummary(): Promise<DiagnosticSummary> {
    if (!this.native) {
      return {
        count: this.memory.length,
        oldest: parseTimestamp(this.memory[0]),
        newest: parseTimestamp(this.memory[this.memory.length - 1]),
        bytes: this.memoryBytes,
        capBytes: this.capBytes,
        available: true,
      }
    }

    await this.flush()
    const files = await this.readNativeFiles()
    let count = 0
    let bytes = 0
    let oldest: string | null = null
    let newest: string | null = null
    for (const file of files) {
      const lines = splitLines(file.data)
      count += lines.length
      bytes += file.size > 0 ? file.size : utf8Bytes(file.data)
      if (oldest === null) oldest = parseTimestamp(lines[0])
      const last = parseTimestamp(lines[lines.length - 1])
      if (last !== null) newest = last
    }
    return { count, oldest, newest, bytes, capBytes: this.capBytes, available: this.available }
  }

  async exportText(): Promise<string> {
    const header = await buildExportHeader()
    let body = ''
    if (this.native) {
      await this.flush()
      const files = await this.readNativeFiles()
      body = files.map((file) => file.data).join('')
    } else if (this.memory.length > 0) {
      body = `${this.memory.join('\n')}\n`
    }
    return body ? `${header}${body}` : header
  }

  // ── 内部：Web 内存淘汰 ──

  private evictMemory(): void {
    while (this.memoryBytes > WEB_CAP_BYTES && this.memory.length > 0) {
      const removed = this.memory.shift()
      if (removed === undefined) break
      this.memoryBytes -= utf8Bytes(removed) + 1
    }
    if (this.memoryBytes < 0) this.memoryBytes = 0
  }

  // ── 内部：native 写入 / 轮转 / 裁剪 ──

  private async appendNative(lines: string[]): Promise<void> {
    if (!this.storage) return
    const chunk = lines.map((line) => `${line}\n`).join('')
    const chunkBytes = utf8Bytes(chunk)
    const currentBytes = await this.getCurrentFileBytes()

    if (currentBytes > 0 && currentBytes + chunkBytes > NATIVE_FILE_CAP_BYTES) {
      const rotationName = await this.nextRotationName()
      await this.storage.rename(CURRENT_FILE, rotationName)
      this.currentFileBytes = 0
      this.currentFileExists = false
    }

    if (!this.currentFileExists) {
      await this.storage.write(CURRENT_FILE, '')
      this.currentFileExists = true
      this.currentFileBytes = 0
    }

    await this.storage.append(CURRENT_FILE, chunk)
    this.currentFileBytes = (this.currentFileBytes ?? 0) + chunkBytes
    this.available = true
    await this.pruneRotations()
  }

  private async getCurrentFileBytes(): Promise<number> {
    if (this.currentFileBytes !== null) return this.currentFileBytes
    if (!this.storage) return 0
    try {
      const listing = await this.storage.list()
      const current = listing.find((file) => file.name === CURRENT_FILE)
      this.currentFileExists = current !== undefined
      this.currentFileBytes = current?.size ?? 0
    } catch {
      // 目录尚不存在等情况：视为空文件，首次 append 时创建。
      this.currentFileBytes = 0
      this.currentFileExists = false
    }
    return this.currentFileBytes
  }

  private async nextRotationName(): Promise<string> {
    const existing = new Set<string>()
    if (this.storage) {
      try {
        for (const file of await this.storage.list()) existing.add(file.name)
      } catch {
        // 列表不可用时按无冲突处理，rename 失败会进入 flush 错误分支。
      }
    }
    let stamp = Date.now()
    while (existing.has(`app.${stamp}.log`)) stamp += 1
    return `app.${stamp}.log`
  }

  private async pruneRotations(): Promise<void> {
    if (!this.storage) return
    let listing: DiagnosticFileInfo[]
    try {
      listing = await this.storage.list()
    } catch {
      return
    }
    const rotations = listing
      .map((file) => ({ name: file.name, stamp: rotationStamp(file.name) }))
      .filter((entry): entry is { name: string; stamp: number } => entry.stamp !== null)
      .sort((a, b) => a.stamp - b.stamp)
    const excess = rotations.length - (MAX_RETAINED_FILES - 1)
    for (let i = 0; i < excess; i++) {
      try {
        await this.storage.delete(rotations[i].name)
      } catch {
        // 单个旧文件删除失败不影响后续日志写入。
      }
    }
  }

  private async readNativeFiles(): Promise<Array<{ name: string; size: number; data: string }>> {
    if (!this.storage) return []
    let listing: DiagnosticFileInfo[]
    try {
      listing = await this.storage.list()
    } catch {
      return []
    }
    const out: Array<{ name: string; size: number; data: string }> = []
    for (const file of orderLogFiles(listing)) {
      try {
        const data = await this.storage.read(file.name)
        out.push({ name: file.name, size: file.size, data })
      } catch {
        // 读取失败时跳过该文件，其余文件仍可用于汇总与导出。
      }
    }
    return out
  }
}

// ─── 默认单例 ─────────────────────────────────────────────────────────────

const defaultLog = new DiagnosticLog({ native: isCapacitor() })

export function recordLine(line: string): void {
  defaultLog.recordLine(line)
}

export function getSummary(): Promise<DiagnosticSummary> {
  return defaultLog.getSummary()
}

export function exportText(): Promise<string> {
  return defaultLog.exportText()
}

// ─── 诊断日志节选 / 导出拼接 ────────────────────────────────────────────────

/** 预览与复制共用的节选预算：一次只取 64KB，剪贴板不会整包 10MB+ 日志。 */
export const EXCERPT_BUDGET_BYTES = 64 * 1024

/** 单段节选上限（客户端段 / 主机段各一半），保证两段都存在时都出现。 */
const SECTION_BUDGET_BYTES = EXCERPT_BUDGET_BYTES / 2
const ERROR_QUOTA_BYTES = 16 * 1024
const EDGE_QUOTA_BYTES = 8 * 1024
const CONTEXT_LINES = 2
const ERROR_LINE_PATTERN = /(error|warn|failed|exception|失败|异常)/i
const GAP_MARKER = '…（节选，完整内容请用「导出日志」）'

export interface DiagnosticHostSection {
  text: string
  truncated: boolean
}

export interface DiagnosticExcerpt {
  text: string
  bytes: number
}

/**
 * 单段节选：异常行 + 前后各 2 行上下文优先（≤16KB），其余留给首 8KB + 尾 8KB。
 * 整段（含标题与省略标记）不超过 SECTION_BUDGET_BYTES。
 */
function excerptSection(header: string, lines: string[]): string {
  const selected = new Set<number>()
  const lineBytes = (index: number): number => utf8Bytes(lines[index]) + 1
  let used = utf8Bytes(header) + 1

  const errorIndexes: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    if (ERROR_LINE_PATTERN.test(lines[index])) errorIndexes.push(index)
  }
  // 从最近的异常往前取；放不下的整块跳过。
  let errorBytes = 0
  for (let cursor = errorIndexes.length - 1; cursor >= 0; cursor -= 1) {
    const center = errorIndexes[cursor]
    const block: number[] = []
    for (
      let index = Math.max(0, center - CONTEXT_LINES);
      index <= Math.min(lines.length - 1, center + CONTEXT_LINES);
      index += 1
    ) {
      if (!selected.has(index)) block.push(index)
    }
    let need = 0
    for (const index of block) need += lineBytes(index)
    if (errorBytes + need > ERROR_QUOTA_BYTES || used + need > SECTION_BUDGET_BYTES) continue
    for (const index of block) {
      selected.add(index)
      errorBytes += lineBytes(index)
      used += lineBytes(index)
    }
  }

  let headBytes = 0
  for (let index = 0; index < lines.length && headBytes < EDGE_QUOTA_BYTES; index += 1) {
    if (selected.has(index)) continue
    const size = lineBytes(index)
    if (headBytes + size > EDGE_QUOTA_BYTES || used + size > SECTION_BUDGET_BYTES) break
    selected.add(index)
    headBytes += size
    used += size
  }

  let tailBytes = 0
  for (let index = lines.length - 1; index >= 0 && tailBytes < EDGE_QUOTA_BYTES; index -= 1) {
    if (selected.has(index)) continue
    const size = lineBytes(index)
    if (tailBytes + size > EDGE_QUOTA_BYTES || used + size > SECTION_BUDGET_BYTES) break
    selected.add(index)
    tailBytes += size
    used += size
  }

  const out: string[] = [header]
  let gap = false
  for (let index = 0; index < lines.length; index += 1) {
    if (selected.has(index)) {
      if (gap) {
        const markerBytes = utf8Bytes(GAP_MARKER) + 1
        if (used + markerBytes <= SECTION_BUDGET_BYTES) {
          out.push(GAP_MARKER)
          used += markerBytes
        }
        gap = false
      }
      out.push(lines[index])
    } else {
      gap = true
    }
  }
  return out.join('\n')
}

/** 主机日志的三种输入：包含 / 读不到 / 该端没有主机日志（web、桌面）。 */
export type DiagnosticHostInput =
  | { status: 'included'; text: string; truncated: boolean }
  | { status: 'missing'; reason: string }
  | { status: 'unsupported' }

/** 生成预览 / 复制共用的 64KB 节选：客户端段与主机段各 32KB；无主机端的端不追加主机段。 */
export function buildDiagnosticExcerpt(input: {
  client: string
  host: DiagnosticHostInput
}): DiagnosticExcerpt {
  const client = excerptSection('===== 客户端日志（节选）=====', splitLines(input.client))
  const host = (() => {
    if (input.host.status === 'unsupported') return ''
    if (input.host.status === 'missing') {
      return ['===== 主机日志 =====', `（主机日志读不到：${input.host.reason}）`].join('\n')
    }
    return excerptSection('===== 主机日志（节选）=====', splitLines(input.host.text))
  })()
  const text = host ? `${client}\n${host}\n` : `${client}\n`
  return { text, bytes: utf8Bytes(text) }
}

/** 导出拼接：客户端全量（exportText 已含 header）+ 主机段（保留最近 5MB，带截断说明）。 */
export function appendHostSection(base: string, host: DiagnosticHostInput): string {
  if (host.status === 'unsupported') return base
  const parts = [base.trimEnd(), '', '===== 主机日志 =====']
  if (host.status === 'missing') {
    parts.push(`（主机日志读不到：${host.reason}）`)
  } else {
    parts.push(host.text.trimEnd())
    if (host.truncated) parts.push('（主机日志已截断：仅保留最近 5 MB）')
  }
  return `${parts.join('\n')}\n`
}
