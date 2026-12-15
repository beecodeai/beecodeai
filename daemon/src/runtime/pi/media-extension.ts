import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getBeecodeaiDir } from '../../env-config'
import { isBailianWorkspaceBaseURL, isOfficialMimoBaseURL } from '../shared/official-provider'
import { supportsPiMediaExtension } from './compatibility'

/**
 * pi 音视频理解扩展：把音频/视频文件变成模型可直接理解的媒体 part。
 *
 * pi 的消息内容只有 text/image，read 工具也只认图片；该扩展覆盖公开的 read
 * 工具：音视频文件返回一段文本与 details（绝对路径、mime、大小、mtime），
 * 请求前按调用编号重新读取。MiMo 和千问音频随工具结果发送，千问视频在
 * 同批工具结果后单独发送，避免百炼忽略音轨。只修改出站请求。
 *
 * codemode 脚本内嵌套 read 的媒体挂在 parent tool 结果上：脚本输出保留，媒体
 * 或缺失说明追加在后面。直接 read 的占位文本由扩展生成，失败时替换为说明，
 * 避免同时出现“已附加”和“不存在”。
 *
 * 媒体字节不写入会话，details 只在会话里留路径；session_start 从会话记录重建
 * tool_call_id → 媒体映射（codemode 用 nestedCalls 的 arguments 重建），恢复
 * 会话后仍能重新附加。加载失败会让 pi 直接退出，因此物化失败时不传
 * --extension；坏文件由 daemon 单测用真实 pi 加载一次拦截。
 */

/**
 * 媒体文件硬上限 35 MiB：本地文件只能走 Base64，MiMo 单媒体 Base64 上限 50 MB，
 * 35 MiB 折合 Base64 约 46.67 MiB（48.93 MB），留出余量。附件上传上限是服务器
 * 存储口径，与这里无关。
 */
export const PI_MEDIA_DEFAULT_MAX_BYTES = 35 * 1024 * 1024

/**
 * 每轮随历史重发的上限 3.5 MiB（Base64 后约 4.89 MB/轮）：短片段常驻上下文；
 * 超过它的媒体只附到模型给出收尾回复为止，之后要看请重新 read。
 */
export const PI_MEDIA_INLINE_MAX_BYTES = 3.5 * 1024 * 1024

/** 官方 MiMo V2.6 系列的模型和协议。 */
export const PI_MEDIA_MODEL_PREFIX = 'mimo-v2.6-'

/** 已验证媒体 wire 的协议：OpenAI 兼容与 Anthropic Messages。 */
export const PI_MEDIA_MODEL_APIS: readonly string[] = ['openai.chat', 'anthropic.messages']

// 百炼要求 Base64 严格小于 10 MB，每 3 字节编码为 4 字符。
const PI_QWEN_MEDIA_MAX_BYTES = 7_499_997

export interface PiMediaExtensionConstants {
  qwenOmni?: boolean
  /** 单个媒体文件上限；单测用更小的值覆盖超限路径。 */
  maxMediaBytes?: number
  /** 每轮重发的分档阈值；单测用更小的值覆盖大媒体路径。 */
  inlineMediaBytes?: number
}

export interface PiMediaCapabilityInput {
  version: string | undefined | null
  modelApi: string | undefined | null
  originalBaseUrl: string | null | undefined
  modelId: string | undefined | null
}

export function isBailianOmniChat(input: Omit<PiMediaCapabilityInput, 'version'>) {
  return (
    input.modelApi === 'openai.chat' &&
    input.modelId?.toLowerCase() === 'qwen3.8-omni-flash' &&
    isBailianWorkspaceBaseURL(input.originalBaseUrl)
  )
}

function mediaProvider(input: PiMediaCapabilityInput) {
  if (!supportsPiMediaExtension(input.version)) return
  if (isBailianOmniChat(input)) return 'qwen'
  if (
    input.modelApi &&
    PI_MEDIA_MODEL_APIS.includes(input.modelApi) &&
    input.modelId?.toLowerCase().startsWith(PI_MEDIA_MODEL_PREFIX) &&
    isOfficialMimoBaseURL(input.originalBaseUrl)
  )
    return 'mimo'
}

/** 扩展源码。上限写成占位符，由 renderPiMediaExtension 渲染。 */
export const PI_MEDIA_EXTENSION_SOURCE = `// BeeCodeAI pi media extension.
//
// Materialized by the daemon into <dataRoot>/runtime/pi/media and loaded with
// --extension. It extends pi's public read tool with audio and video input: a
// media file returns a short text result while the bytes are attached to the
// provider request as native media parts.
//
// Media bytes are never persisted; the tool result details keep the absolute
// path and the request hook re-reads the file. The maps are keyed by tool call
// id and rebuilt from session entries, so a resumed session keeps working and
// arbitrary tool text cannot request another file.

import * as piSdk from '@earendil-works/pi-coding-agent'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, isAbsolute, join, resolve as nodeResolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_MEDIA_BYTES = __MAX_MEDIA_BYTES__
const INLINE_MEDIA_BYTES = __INLINE_MAX_BYTES__
const QWEN_OMNI = __QWEN_OMNI__

const MEDIA_TYPES = {
  '.mp3': { kind: 'audio', mime: 'audio/mpeg', format: 'mp3' },
  '.wav': { kind: 'audio', mime: 'audio/wav', format: 'wav' },
  '.m4a': { kind: 'audio', mime: 'audio/mp4', format: 'm4a' },
  '.ogg': { kind: 'audio', mime: 'audio/ogg', format: 'ogg' },
  '.oga': { kind: 'audio', mime: 'audio/ogg', format: 'ogg' },
  '.flac': { kind: 'audio', mime: 'audio/flac', format: 'flac' },
  '.mp4': { kind: 'video', mime: 'video/mp4' },
  '.m4v': { kind: 'video', mime: 'video/mp4' },
  '.mov': { kind: 'video', mime: 'video/quicktime' },
  '.avi': { kind: 'video', mime: 'video/x-msvideo' },
  '.wmv': { kind: 'video', mime: 'video/x-ms-wmv' },
}

if (QWEN_OMNI) {
  MEDIA_TYPES['.aac'] = { kind: 'audio', mime: 'audio/aac', format: 'aac' }
  MEDIA_TYPES['.mkv'] = { kind: 'video', mime: 'video/x-matroska' }
  MEDIA_TYPES['.flv'] = { kind: 'video', mime: 'video/x-flv' }
  MEDIA_TYPES['.webm'] = { kind: 'video', mime: 'video/webm' }
}

function formats(kind) {
  return Object.keys(MEDIA_TYPES)
    .filter(ext => MEDIA_TYPES[ext].kind === kind && ext !== '.oga' && ext !== '.m4v')
    .map(ext => ext.slice(1)).join(', ')
}
const AUDIO_FORMATS = formats('audio')
const VIDEO_FORMATS = formats('video')

const UNSUPPORTED_MEDIA_TYPES = {
  '.webm': 'video',
  '.mkv': 'video',
  '.flv': 'video',
  '.mpg': 'video',
  '.mpeg': 'video',
  '.3gp': 'video',
  '.aac': 'audio',
  '.wma': 'audio',
  '.aiff': 'audio',
  '.aif': 'audio',
  '.opus': 'audio',
}

const UNICODE_SPACES = /[\\u00A0\\u2000-\\u200A\\u202F\\u205F\\u3000]/g
const NARROW_NO_BREAK_SPACE = '\\u202F'

/** Direct read results, keyed by the model-issued read tool call id. */
const mediaByCall = new Map()
/** codemode parent call id -> media details read by nested read calls. */
const parentMedia = new Map()

// Show the exact byte ceiling when rounded MiB values can look identical.
function mediaLimitText() {
  if (QWEN_OMNI) return (MAX_MEDIA_BYTES / 1048576).toFixed(2) + ' MiB (' + MAX_MEDIA_BYTES + ' bytes)'
  return formatBytes(MAX_MEDIA_BYTES)
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MiB'
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KiB'
  return Math.round(bytes) + ' B'
}

// ─── Path resolution ─────────────────────────────────────────────────
// Mirrors pi's utils/paths.ts (normalizePath / resolvePath) and
// tools/path-utils.ts (resolveReadPath), which are not exported from the
// package entry point. The daemon tests compare both implementations on the
// same inputs so a pi upgrade that changes the rules surfaces as a failure.

/** Convert Git Bash, MSYS, Cygwin and WSL drive paths to native Windows paths. */
function normalizeWindowsShellPath(value) {
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\\\')) return value
  const match = /^\\/(?:mnt\\/|cygdrive\\/)?([a-z])(?:\\/(.*))?$/i.exec(value)
  if (!match) return value
  const suffix = match[2] === undefined ? undefined : match[2].replaceAll('/', '\\\\')
  return match[1].toUpperCase() + ':\\\\' + (suffix === undefined ? '' : suffix)
}

/**
 * Normalize one path the way pi does before resolving it: strip "@", fold
 * Unicode spaces, expand "~", convert "file://" URLs, translate Windows shell
 * drive paths. Platform and home are parameters so tests can cover the Windows
 * "~\\\\" form on any host.
 */
function normalizeInputPath(input, options = {}) {
  const platform = options.platform === undefined ? process.platform : options.platform
  const home = options.home === undefined ? homedir() : options.home
  let normalized = input.replace(UNICODE_SPACES, ' ')
  if (normalized.startsWith('@')) normalized = normalized.slice(1)
  if (platform === 'win32') normalized = normalizeWindowsShellPath(normalized)
  if (normalized === '~') return home
  if (
    normalized.startsWith('~/') ||
    (platform === 'win32' && normalized.startsWith('~\\\\'))
  ) {
    return join(home, normalized.slice(2))
  }
  if (/^file:\\/\\//.test(normalized)) return fileURLToPath(normalized)
  return normalized
}

function resolveToCwd(input, cwd, options = {}) {
  const normalized = normalizeInputPath(input, options)
  const base = normalizeInputPath(cwd, options)
  return isAbsolute(normalized) ? nodeResolvePath(normalized) : nodeResolvePath(base, normalized)
}

function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** macOS screenshot names use a narrow no-break space before AM/PM. */
function macOsScreenshotVariant(path) {
  return path.replace(/ (AM|PM)\\./gi, NARROW_NO_BREAK_SPACE + '$1.')
}

/** macOS stores filenames in NFD form. */
function nfdVariant(path) {
  return path.normalize('NFD')
}

/** macOS screenshot names use U+2019 where users type U+0027. */
function curlyQuoteVariant(path) {
  return path.replace(/'/g, '\\u2019')
}

/**
 * Resolve a read path like pi's resolveReadPath: the plain path first, then the
 * macOS filename variants when the plain one does not exist.
 */
function resolveReadPath(input, cwd, options = {}) {
  const resolved = resolveToCwd(input, cwd, options)
  if (isFile(resolved)) return resolved
  const variants = [
    macOsScreenshotVariant(resolved),
    nfdVariant(resolved),
    curlyQuoteVariant(resolved),
    curlyQuoteVariant(nfdVariant(resolved)),
  ]
  for (const variant of variants) {
    if (variant !== resolved && isFile(variant)) return variant
  }
  return resolved
}

// ─── Media classification ────────────────────────────────────────────

/** Details for a path known only by extension (used when rebuilding a session). */
function detailsForPath(path) {
  const type = MEDIA_TYPES[extname(path).toLowerCase()]
  if (!type) return undefined
  const details = {
    mediaPath: path,
    mediaMime: type.mime,
    mediaKind: type.kind,
  }
  if (type.format) details.mediaFormat = type.format
  return details
}

function mediaDetails(path, type, stats) {
  const details = detailsForPath(path)
  if (!details) return undefined
  details.mediaBytes = stats.size
  details.mediaMtimeMs = stats.mtimeMs
  return details
}

/**
 * Returns undefined for files the built-in read tool handles, otherwise the
 * media result or an explicit unsupported/oversized note.
 */
function inspectMedia(path) {
  const extension = extname(path).toLowerCase()
  const type = MEDIA_TYPES[extension]
  const unsupportedKind = UNSUPPORTED_MEDIA_TYPES[extension]
  if (!type && !unsupportedKind) return undefined
  let stats
  try {
    stats = statSync(path)
  } catch {
    return undefined
  }
  if (!stats.isFile()) return undefined
  if (!type) {
    return {
      kind: 'unsupported',
      text:
        'Unsupported ' +
        unsupportedKind +
        ' format ' +
        extension +
        ': ' +
        path +
        '. Supported: ' +
        AUDIO_FORMATS +
        ' audio and ' +
        VIDEO_FORMATS +
        ' video. Convert the file to a supported format first.',
    }
  }
  if (stats.size > MAX_MEDIA_BYTES) {
    return {
      kind: 'too-large',
      text:
        'Media file is too large to attach (' +
        formatBytes(stats.size) +
        '; limit ' +
        mediaLimitText() +
        '): ' +
        path,
    }
  }
  let text =
    'Attached ' +
    type.kind +
    ' ' +
    path +
    ' (' +
    type.mime +
    ', ' +
    formatBytes(stats.size) +
    ')'
  if (stats.size > INLINE_MEDIA_BYTES) {
    // 大档：说清「这轮能看到」和「之后要看就重新 read」，不写注入机制。
    text += '. Available for this turn only; read the file again to look at it later.'
  } else {
    text += '. The media is part of this conversation; understand it directly.'
  }
  return { kind: 'media', text, details: mediaDetails(path, type, stats) }
}

// ─── read tool override ──────────────────────────────────────────────

function installReadTool(pi) {
  if (typeof pi.getActiveTools !== 'function' || !pi.getActiveTools().includes('read')) return
  if (typeof piSdk.createReadToolDefinition !== 'function') {
    console.error('[pi-media] pi has no createReadToolDefinition; keeping the built-in read tool')
    return
  }
  const definition = piSdk.createReadToolDefinition(process.cwd())
  const originalExecute = definition.execute.bind(definition)
  definition.description +=
    ' Audio and video files (' +
    AUDIO_FORMATS +
    ', ' +
    VIDEO_FORMATS +
    ') are attached to the conversation as native media so you can understand them directly.'
  definition.execute = async (toolCallId, params, signal, onUpdate, ctx) => {
    try {
      const input = params && typeof params.path === 'string' ? params.path : ''
      if (input) {
        const path = resolveReadPath(input, (ctx && ctx.cwd) || process.cwd())
        const media = inspectMedia(path)
        if (media) {
          if (media.kind === 'media') {
            mediaByCall.set(toolCallId, media.details)
            return {
              content: [{ type: 'text', text: media.text }],
              details: media.details,
              structuredContent: media.text,
            }
          }
          return {
            content: [{ type: 'text', text: media.text }],
            structuredContent: media.text,
          }
        }
      }
    } catch (error) {
      console.error('[pi-media] media read failed: ' + String(error))
    }
    return originalExecute(toolCallId, params, signal, onUpdate, ctx)
  }
  pi.registerTool(definition)
}

// ─── Session rebuild ────────────────────────────────────────────────

function rebuildFromSession(sessionManager) {
  let entries = []
  try {
    entries =
      sessionManager && typeof sessionManager.getEntries === 'function'
        ? sessionManager.getEntries()
        : []
  } catch (error) {
    console.error('[pi-media] cannot read session entries: ' + String(error))
    return
  }
  const cwd =
    sessionManager && typeof sessionManager.getCwd === 'function'
      ? sessionManager.getCwd()
      : process.cwd()
  for (const entry of entries) {
    const message = entry && entry.message
    if (!message || message.role !== 'toolResult') continue
    if (message.toolName === 'read') {
      const details = message.details
      if (details && typeof details.mediaPath === 'string') {
        mediaByCall.set(message.toolCallId, details)
      }
      continue
    }
    if (message.toolName !== 'codemode') continue
    const calls =
      message.nestedCalls && Array.isArray(message.nestedCalls.calls)
        ? message.nestedCalls.calls
        : []
    const media = []
    for (const call of calls) {
      if (!call || call.name !== 'read' || call.status !== 'ok') continue
      const argumentsValue = call.arguments
      if (!argumentsValue || typeof argumentsValue.path !== 'string') continue
      const path = resolveReadPath(argumentsValue.path, cwd)
      const details = detailsForPath(path)
      if (details) media.push(details)
    }
    if (media.length > 0) parentMedia.set(message.toolCallId, media)
  }
}

// ─── Provider payload injection ─────────────────────────────────────

/** Read state used at request time; the file may have changed since read. */
function mediaState(details) {
  try {
    const stats = statSync(details.mediaPath)
    if (!stats.isFile()) return { ok: false, reason: 'missing' }
    if (stats.size > MAX_MEDIA_BYTES) return { ok: false, reason: 'too-large', size: stats.size }
    return {
      ok: true,
      data: readFileSync(details.mediaPath).toString('base64'),
      size: stats.size,
      mtimeMs: stats.mtimeMs,
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: false, reason: 'missing' }
    return { ok: false, reason: 'unreadable', message: String((error && error.message) || error) }
  }
}

function failureText(details, state) {
  if (state.reason === 'missing') {
    return (
      'Media file is no longer available: ' +
      details.mediaPath +
      '. Read it again after it is restored.'
    )
  }
  if (state.reason === 'too-large') {
    return (
      'Media file is too large to attach (' +
      formatBytes(state.size) +
      '; limit ' +
      mediaLimitText() +
      '): ' +
      details.mediaPath +
      '. Convert or trim it, then read it again.'
    )
  }
  return (
    'Media could not be attached (' +
    (state.message || 'unreadable') +
    '): ' +
    details.mediaPath +
    '. Read it again or check the extension logs.'
  )
}

function nestedFailureText(details, state) {
  if (state.reason === 'missing') {
    return (
      'The script read ' +
      details.mediaPath +
      ', but the media file no longer exists; only the script output is available.'
    )
  }
  if (state.reason === 'too-large') {
    return (
      'The script read ' +
      details.mediaPath +
      ', but the media file is too large to attach (' +
      formatBytes(state.size) +
      '; limit ' +
      mediaLimitText() +
      '); only the script output is available.'
    )
  }
  return (
    'The script read ' +
    details.mediaPath +
    ', but the media could not be attached (' +
    (state.message || 'unreadable') +
    '); only the script output is available.'
  )
}

function openAiPart(details, state) {
  if (details.mediaKind === 'audio') {
    return {
      type: 'input_audio',
      input_audio: { data: QWEN_OMNI ? 'data:;base64,' + state.data : state.data, format: details.mediaFormat || 'wav' },
    }
  }
  return {
    type: 'video_url',
    video_url: { url: 'data:' + (QWEN_OMNI ? '' : details.mediaMime) + ';base64,' + state.data },
  }
}

function anthropicPart(details, state) {
  return {
    type: details.mediaKind === 'audio' ? 'audio' : 'video',
    source: { type: 'base64', media_type: details.mediaMime, data: state.data },
  }
}

function contentBlocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (Array.isArray(content)) return content.slice()
  return []
}

/** Assistant 的消息里是否带非空文字。 */
function hasTextContent(content) {
  if (typeof content === 'string') return content.trim().length > 0
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (
      block &&
      block.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.trim() !== ''
    ) {
      return true
    }
  }
  return false
}

/** Assistant 是否在请求工具调用：OpenAI 的 tool_calls / Anthropic 的 tool_use。 */
function requestsToolCall(message) {
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return true
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block && (block.type === 'tool_use' || block.type === 'tool_call')) return true
    }
  }
  return false
}

/**
 * 收尾回复：assistant 有文字且不带工具调用。
 *
 * 工具调用轮无论带不带文字都不算作答——否则模型「说一句 + 调工具」之后媒体就
 * 消失，它真正作答时只能凭记忆编。
 */
function isFinalReply(message) {
  if (!message || message.role !== 'assistant') return false
  if (requestsToolCall(message)) return false
  return hasTextContent(message.content)
}

/** 最后一条收尾回复的下标；没有收尾回复返回 -1。 */
function lastFinalReplyIndex(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isFinalReply(messages[index])) return index
  }
  return -1
}

/**
 * Attaches one media group to a tool result. A direct read owns its
 * placeholder, so a failure replaces it; a codemode result keeps the script
 * output and only appends a note. Media above the inline threshold is skipped
 * once the model closed the turn with a final reply, which keeps later
 * requests small.
 */
function attachGroup(blocks, direct, nested, makePart, attached, allowLargeMedia, batch, callId) {
  let changed = false
  for (const details of direct ? [direct] : nested) {
    const state = mediaState(details)
    const video = QWEN_OMNI && details.mediaKind === 'video'
    const target = video && batch?.get(callId)
    if (!state.ok || (video && !target)) {
      const text = state.ok
        ? 'Video not attached: no matching tool call.'
        : direct ? failureText(details, state) : nestedFailureText(details, state)
      if (direct) return { blocks: [{ type: 'text', text }], replaced: true, changed: true }
      blocks.push({ type: 'text', text })
      changed = true
      continue
    }
    if (!allowLargeMedia && state.size > INLINE_MEDIA_BYTES) continue
    const key = details.mediaPath + ':' + state.size + ':' + state.mtimeMs
    if (attached.has(key)) continue
    attached.add(key)
    if (video) {
      target.push({ type: 'text', text: 'Video from read tool result (' + callId + '):' }, makePart(details, state))
      continue
    }
    blocks.push({ type: 'text', text: 'Media read from ' + details.mediaPath + ':' })
    blocks.push(makePart(details, state))
    changed = true
  }
  return { blocks, replaced: false, changed }
}

function attachToPayload(payload) {
  if (!payload || !Array.isArray(payload.messages)) return undefined
  const attached = new Set()
  let batch
  let firstVideoContent
  let videoCount = 0
  const messages = []
  const lastReply = lastFinalReplyIndex(payload.messages)
  let changed = false
  // Bailian drops the soundtrack in tool messages. Append a single video
  // message after all parallel results, preserving the model's call order.
  function flushVideos() {
    if (!batch) return
    const content = Array.from(batch.values()).flat()
    if (content.length) {
      firstVideoContent ??= content
      videoCount += content.filter(part => part.type === 'video_url').length
      messages.push({ role: 'user', content })
      changed = true
    }
    batch = undefined
  }
  for (const [index, message] of payload.messages.entries()) {
    if (QWEN_OMNI && message?.role !== 'tool') {
      flushVideos()
      if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
        batch = new Map(message.tool_calls.map(call => [call.id, []]))
      }
    }
    messages.push(attachResult(message, index > lastReply))
  }
  flushVideos()
  if (videoCount > 1) {
    firstVideoContent.unshift({ type: 'text', text: 'Multiple videos are included. Bailian may omit all video audio if any video lacks an audio track. If sound matters, explain this limitation and ask the user to send each video in a separate task. Do not infer silence from missing audio.' })
  }
  return changed ? { ...payload, messages } : undefined

  function attachResult(message, allowLargeMedia) {
    if (!message || typeof message !== 'object') return message
    // OpenAI-compatible chat: tool results are role "tool" messages.
    if (message.role === 'tool' && typeof message.tool_call_id === 'string') {
      const direct = mediaByCall.get(message.tool_call_id)
      const nested = parentMedia.get(message.tool_call_id)
      if (!direct && !nested) return message
      const group = attachGroup(
        contentBlocks(message.content),
        direct,
        nested || [],
        openAiPart,
        attached,
        allowLargeMedia,
        batch,
        message.tool_call_id,
      )
      if (!group.changed) return message
      changed = true
      return Object.assign({}, message, {
        content: group.replaced ? group.blocks[0].text : group.blocks,
      })
    }
    // Anthropic messages: tool results are blocks inside a user message.
    if (!Array.isArray(message.content)) return message
    if (!message.content.some((block) => block && block.type === 'tool_result')) return message
    let localChanged = false
    const content = message.content.map((block) => {
      if (!block || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') {
        return block
      }
      const direct = mediaByCall.get(block.tool_use_id)
      const nested = parentMedia.get(block.tool_use_id)
      if (!direct && !nested) return block
      const group = attachGroup(
        contentBlocks(block.content),
        direct,
        nested || [],
        anthropicPart,
        attached,
        allowLargeMedia,
      )
      if (!group.changed) return block
      localChanged = true
      if (group.replaced) return Object.assign({}, block, { content: group.blocks[0].text })
      return Object.assign({}, block, { content: group.blocks })
    })
    if (!localChanged) return message
    changed = true
    return Object.assign({}, message, { content })
  }
}

export default function (pi) {
  try {
    pi.on('session_start', (_event, ctx) => {
      rebuildFromSession(ctx && ctx.sessionManager)
      installReadTool(pi)
    })
    pi.on('tool_result', (event) => {
      if (!event || !event.details || typeof event.details.mediaPath !== 'string') return
      if (event.parentToolCallId) {
        const list = parentMedia.get(event.parentToolCallId) || []
        list.push(event.details)
        parentMedia.set(event.parentToolCallId, list)
      }
    })
    pi.on('before_provider_request', (event) => {
      try {
        return attachToPayload(event && event.payload)
      } catch (error) {
        throw new Error(
          'pi-media: cannot attach media to the provider request: ' +
            String((error && error.message) || error),
        )
      }
    })
  } catch (error) {
    console.error('[pi-media] registration failed; keeping the built-in read tool: ' + String(error))
  }
}

// Test-only helpers; pi only calls the default export.
export const __test = { normalizeInputPath, resolveReadPath, inspectMedia, detailsForPath }
`

export function renderPiMediaExtension(options: PiMediaExtensionConstants = {}): string {
  const maxMediaBytes =
    options.maxMediaBytes ??
    (options.qwenOmni ? PI_QWEN_MEDIA_MAX_BYTES : PI_MEDIA_DEFAULT_MAX_BYTES)
  const inlineMediaBytes = options.inlineMediaBytes ?? PI_MEDIA_INLINE_MAX_BYTES
  if (!Number.isSafeInteger(maxMediaBytes) || maxMediaBytes <= 0) {
    throw new Error('maxMediaBytes must be a positive integer')
  }
  if (!Number.isSafeInteger(inlineMediaBytes) || inlineMediaBytes <= 0) {
    throw new Error('inlineMediaBytes must be a positive integer')
  }
  return PI_MEDIA_EXTENSION_SOURCE.replace('__QWEN_OMNI__', String(!!options.qwenOmni))
    .replace('__MAX_MEDIA_BYTES__', String(maxMediaBytes))
    .replace('__INLINE_MAX_BYTES__', String(inlineMediaBytes))
}

/** 原子写入扩展文件；失败返回 undefined，会话继续用内置 read。 */
export function materializePiMediaExtension(
  options: PiMediaExtensionConstants = {},
): string | undefined {
  const directory = join(getBeecodeaiDir(), 'runtime', 'pi', 'media')
  const extensionPath = join(directory, options.qwenOmni ? 'pi-media-qwen.mjs' : 'pi-media.mjs')
  const temporary = join(directory, 'pi-media.' + process.pid + '.' + randomUUID() + '.mjs')
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(temporary, renderPiMediaExtension(options), {
      encoding: 'utf8',
      mode: 0o600,
    })
    renameSync(temporary, extensionPath)
    return extensionPath
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // best effort
    }
    const message = error instanceof Error ? error.message : String(error)
    console.warn('[pi] cannot materialize the media extension: ' + message)
    return undefined
  }
}

/** 满足条件时物化扩展并返回路径；否则 undefined（不传 --extension）。 */
export function preparePiMediaExtension(
  input: PiMediaCapabilityInput,
  options: PiMediaExtensionConstants = {},
): string | undefined {
  const provider = mediaProvider(input)
  if (!provider) return undefined
  return materializePiMediaExtension({ ...options, qwenOmni: provider === 'qwen' })
}
