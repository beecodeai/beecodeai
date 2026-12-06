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
import { localRuntime } from '@/services/local-runtime'
import { getServerUrl } from '@/services/server-url'
import { isCapacitor, isTauri } from '@/utils/platform'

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
  oldest: string | null
  newest: string | null
  bytes: number
  capBytes: number
  available: boolean
}

export interface DiagnosticLogOptions {
  native: boolean
  storage?: DiagnosticStorage
  /** native：由 JS 选出最旧 / 最新文件，原生只读首尾行；避免整份读两个 2MB 文件。 */
  readEdges?: (files: string[]) => Promise<{ oldest: string | null; newest: string | null }>
}

// ─── 纯函数（可单测） ─────────────────────────────────────────────────────

const textEncoder = new TextEncoder()

/** 错误转一行；客户端读不到时写进导出，不吞掉。 */
function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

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
  // 桌面壳不是 Capacitor；导出头要能区分 desktop / web。
  if (isTauri()) return 'desktop'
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
  private readonly readEdges: DiagnosticLogOptions['readEdges'] | null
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
    this.readEdges = options.readEdges ?? null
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
        oldest: parseTimestamp(this.memory[0]),
        newest: parseTimestamp(this.memory[this.memory.length - 1]),
        bytes: this.memoryBytes,
        capBytes: this.capBytes,
        available: true,
      }
    }

    await this.flush()
    const files = await this.listFiles()
    let bytes = 0
    for (const file of files) bytes += file.size
    let oldest: string | null = null
    let newest: string | null = null
    if (files.length > 0) {
      // 文件顺序由 JS 的 orderLogFiles 定；原生只负责读这两个文件的首行 / 尾行。
      if (this.readEdges) {
        try {
          const edges = await this.readEdges([files[0].name, files[files.length - 1].name])
          oldest = edges.oldest
          newest = edges.newest
        } catch {
          // 原生读不到时退回整份读，汇总不能因此变成空。
        }
      }
      if (!oldest && !newest) {
        oldest = await this.fileFirstTimestamp(files[0].name)
        newest = await this.fileLastTimestamp(files[files.length - 1].name)
      }
    }
    return { oldest, newest, bytes, capBytes: this.capBytes, available: this.available }
  }

  /** 客户端段：全部轮转日志拼起来，按 UTF-8 字节切「头 512KB + 尾 1.5MB」。 */
  async exportClientSegment(): Promise<DiagnosticSegment> {
    const { text, errors } = await this.collectClientText()
    const bytes = this.native ? await this.totalFileBytes() : this.memoryBytes
    // 内存里的客户端日志不是文件：没有日志就是「空」，预览不摆导出头那几行。
    // 只有 native 的文件存储才谈「没有这个文件」。
    const empty = bytes === 0 && errors.length === 0
    const window = byteWindow(text)
    return {
      key: 'client',
      title: '客户端日志',
      bytes,
      shownBytes: empty ? 0 : utf8Bytes(window.text),
      truncated: window.truncated,
      missing: this.native && empty,
      error: errors.length > 0 ? errors.join('；') : undefined,
      text: empty ? '' : window.text,
    }
  }

  private async listFiles(): Promise<DiagnosticFileInfo[]> {
    if (!this.storage) return []
    try {
      return orderLogFiles(await this.storage.list())
    } catch {
      return []
    }
  }

  private async totalFileBytes(): Promise<number> {
    const files = await this.listFiles()
    let bytes = 0
    for (const file of files) bytes += file.size
    return bytes
  }

  private async fileFirstTimestamp(name: string): Promise<string | null> {
    if (!this.storage) return null
    try {
      return parseTimestamp(splitLines(await this.storage.read(name))[0])
    } catch {
      return null
    }
  }

  private async fileLastTimestamp(name: string): Promise<string | null> {
    if (!this.storage) return null
    try {
      const lines = splitLines(await this.storage.read(name))
      return parseTimestamp(lines[lines.length - 1])
    } catch {
      return null
    }
  }

  async exportText(): Promise<string> {
    return (await this.collectClientText()).text
  }

  /** 客户端段正文 + 读不到的文件；导出 / 预览 / README 共用这一份错误。 */
  private async collectClientText(): Promise<{ text: string; errors: string[] }> {
    const header = await buildExportHeader()
    if (!this.native) {
      const body = this.memory.length > 0 ? `${this.memory.join('\n')}\n` : ''
      return { text: body ? `${header}${body}` : header, errors: [] }
    }
    await this.flush()
    const { files, errors } = await this.readNativeFiles()
    const body = files.map((file) => file.data).join('')
    const errorBlock =
      errors.length > 0 ? `\n${errors.map((item) => `（读取失败：${item}）`).join('\n')}\n` : ''
    return { text: body ? `${header}${body}${errorBlock}` : `${header}${errorBlock}`, errors }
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

  private async readNativeFiles(): Promise<{
    files: Array<{ name: string; size: number; data: string }>
    errors: string[]
  }> {
    if (!this.storage) return { files: [], errors: [] }
    let listing: DiagnosticFileInfo[]
    try {
      listing = await this.storage.list()
    } catch (error) {
      return { files: [], errors: [`目录：${describeError(error)}`] }
    }
    const files: Array<{ name: string; size: number; data: string }> = []
    const errors: string[] = []
    for (const file of orderLogFiles(listing)) {
      try {
        const data = await this.storage.read(file.name)
        files.push({ name: file.name, size: file.size, data })
      } catch (error) {
        // 读不到也不能静默丢：文件名 + 原因写进客户端段与 README。
        errors.push(`${file.name}：${describeError(error)}`)
      }
    }
    return { files, errors }
  }
}

// ─── 默认单例 ─────────────────────────────────────────────────────────────

const capacitorNative = isCapacitor()
const defaultLog = new DiagnosticLog({
  native: capacitorNative,
  readEdges: capacitorNative ? (files) => localRuntime.readLogEdgeLines({ files }) : undefined,
})

export function recordLine(line: string): void {
  defaultLog.recordLine(line)
}

export function getSummary(): Promise<DiagnosticSummary> {
  return defaultLog.getSummary()
}

// ─── 诊断日志分段 / 预览节选 / 客户端窗口 ────────────────────────────────────

/** 预览每段展示的行数：人读日志的单位是行，不是字节。 */
export const PREVIEW_LINES_PER_SEGMENT = 50
/** 导出时每段取多少：头 512KB + 尾 1.5MB。 */
export const SEGMENT_CAP_BYTES = 2 * 1024 * 1024
const SEGMENT_HEAD_BYTES = 512 * 1024
/** 行边界最多再找 64KB：单行超过窗口时宁可在行内截断，也不能把整行/整文件读进内存。 */
const LINE_SCAN_BYTES = 64 * 1024

/** 一段诊断日志：本机服务侧由 native 读，客户端段由这里切。 */
export interface DiagnosticSegment {
  key: string
  title: string
  bytes: number
  shownBytes: number
  truncated: boolean
  missing: boolean
  /** 预览是否只给了后 50 行；native 预览直接给 50 行时由它说明，不能按行数反推。 */
  omitted?: boolean
  /** 这一段读取失败的原因；有值时预览 / 导出都写这一行，页面仍可继续。 */
  error?: string
  text: string
}

export interface DiagnosticExcerpt {
  text: string
  bytes: number
}

/** 去掉整数后的 .0：166.0 KB → 166 KB，2.0 MB → 2 MB。 */
function trimZero(value: string): string {
  return value.endsWith('.0') ? value.slice(0, -2) : value
}

export function formatDiagnosticBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${trimZero((bytes / 1024).toFixed(1))} KB`
  return `${trimZero((bytes / 1024 / 1024).toFixed(1))} MB`
}

/** 头部窗口按行边界结束：最多再多读一行。 */
function headEnd(bytes: Uint8Array, headBytes: number): number {
  let end = Math.min(headBytes, bytes.length)
  const limit = Math.min(bytes.length, end + LINE_SCAN_BYTES)
  while (end < limit) {
    const value = bytes[end]
    end += 1
    if (value === 0x0a) break
  }
  return end
}

/** 尾部窗口按行边界开始：跳到下一个换行之后。 */
function tailStart(bytes: Uint8Array, start: number): number {
  if (start <= 0) return 0
  let index = start
  const limit = Math.min(bytes.length, start + LINE_SCAN_BYTES)
  while (index < limit) {
    const value = bytes[index]
    index += 1
    if (value === 0x0a) break
  }
  return index
}

/** 按字节切「头 + 尾」窗口；边界落在行首/行尾，不会劈开多字节字符。 */
export function byteWindow(
  text: string,
  cap = SEGMENT_CAP_BYTES,
): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= cap) return { text, truncated: false }
  const headStop = headEnd(bytes, SEGMENT_HEAD_BYTES)
  const tailBegin = tailStart(bytes, bytes.length - (cap - SEGMENT_HEAD_BYTES))
  const dropped = Math.max(0, tailBegin - headStop)
  const decoder = new TextDecoder()
  const head = decoder.decode(bytes.slice(0, headStop))
  const tail = decoder.decode(bytes.slice(tailBegin))
  return {
    text: `${head}\n…（中间已截断 ${Math.round(dropped / 1024)} KB）…\n${tail}`,
    truncated: true,
  }
}

function segmentHeader(segment: DiagnosticSegment, omitted: boolean): string {
  if (segment.error) return `===== ${segment.title} · 读取失败 =====`
  if (segment.missing) return `===== ${segment.title} · 没有这个文件 =====`
  if (segment.bytes === 0) return `===== ${segment.title} · 空 =====`
  const size = formatDiagnosticBytes(segment.bytes)
  // 预览只取最近 50 行：段头说明的是「预览少显示了」，不是 2MB 窗口截断。
  return omitted
    ? `===== ${segment.title} · ${size} · 最近 ${PREVIEW_LINES_PER_SEGMENT} 行 =====`
    : `===== ${segment.title} · ${size} =====`
}

/**
 * 预览：每段只取最近 50 行，段头写清原始大小与是否截断。
 *
 * 不按字节设上限：字节会切在行中间，而且不同日志行长差三倍，同样 16KB 看到的行数完全不同。
 * 总量随段数自然有界（9 段 × 50 行），不随文件增长。
 */
export function buildExcerpt(segments: DiagnosticSegment[]): DiagnosticExcerpt {
  const blocks = segments.map((segment) => {
    if (segment.error) return `${segmentHeader(segment, false)}\n（读取失败：${segment.error}）`
    if (segment.missing) return `${segmentHeader(segment, false)}\n（没有这个文件）`
    const lines = splitLines(segment.text)
    if (lines.length === 0) return `${segmentHeader(segment, false)}\n（空）`
    const omitted = segment.omitted ?? lines.length > PREVIEW_LINES_PER_SEGMENT
    const shown = lines.slice(Math.max(0, lines.length - PREVIEW_LINES_PER_SEGMENT))
    return [segmentHeader(segment, omitted), ...shown].join('\n')
  })
  const text = blocks.join('\n\n')
  return { text, bytes: utf8Bytes(text) }
}

/** 客户端日志窗口（预览与导出共用同一份）。 */
export function buildClientSegment(): Promise<DiagnosticSegment> {
  return defaultLog.exportClientSegment()
}
