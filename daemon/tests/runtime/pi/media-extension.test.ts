import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PI_MEDIA_MIN_VERSION } from '../../../src/runtime/pi/compatibility'
import {
  materializePiMediaExtension,
  PI_MEDIA_DEFAULT_MAX_BYTES,
  PI_MEDIA_INLINE_MAX_BYTES,
  PI_MEDIA_MODEL_APIS,
  preparePiMediaExtension,
  renderPiMediaExtension,
} from '../../../src/runtime/pi/media-extension'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let tempRoot: string
let previousDir: string | undefined
let previousHome: string | undefined

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'pi-media-'))
  previousDir = process.env.BEECODEAI_DIR
  previousHome = process.env.HOME
  process.env.BEECODEAI_DIR = tempRoot
  process.env.HOME = tempRoot

  // 让扩展里的 @earendil-works/pi-coding-agent 在本目录解析到真实安装。
  const piCli = spawnSync('which', ['pi'], { encoding: 'utf8' }).stdout.trim()
  expect(piCli).not.toBe('')
  const piPackageRoot = dirname(dirname(dirname(realpathSync(piCli))))
  mkdirSync(join(tempRoot, 'node_modules', '@earendil-works'), { recursive: true })
  symlinkSync(
    piPackageRoot,
    join(tempRoot, 'node_modules', '@earendil-works', 'pi-coding-agent'),
    'dir',
  )
})

afterEach(() => {
  if (previousDir === undefined) delete process.env.BEECODEAI_DIR
  else process.env.BEECODEAI_DIR = previousDir
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  rmSync(tempRoot, { recursive: true, force: true })
})

function writeFixture(name: string, bytes: number | Buffer | string): string {
  const path = join(tempRoot, name)
  mkdirSync(dirname(path), { recursive: true })
  if (typeof bytes === 'number') writeFileSync(path, Buffer.alloc(bytes, 7))
  else writeFileSync(path, bytes)
  return path
}

type Handler = (event: unknown, ctx?: unknown) => unknown
type ToolDefinition = {
  description: string
  execute: (
    id: string,
    params: { path: string },
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: { cwd?: string },
  ) => Promise<{
    content: Array<{ type: string; text?: string; data?: string }>
    details?: any
    structuredContent?: unknown
  }>
}

type Loaded = {
  handlers: Map<string, Handler>
  definition: ToolDefinition
  entries: unknown[]
  cwd: string
  test: {
    normalizeInputPath: (input: string, options?: { platform?: string; home?: string }) => string
    resolveReadPath: (input: string, cwd: string, options?: unknown) => string
    inspectMedia: (path: string) => any
    detailsForPath: (path: string) => any
  }
}

async function loadExtension(
  options: {
    qwenOmni?: boolean
    maxMediaBytes?: number
    inlineMediaBytes?: number
    entries?: unknown[]
  } = {},
): Promise<Loaded> {
  const source = renderPiMediaExtension(options)
  const extensionPath = join(tempRoot, 'pi-media-' + Math.random().toString(36).slice(2) + '.mjs')
  writeFileSync(extensionPath, source)
  const module = (await import(pathToFileURL(extensionPath).href)) as {
    default: (pi: unknown) => void
    __test: Loaded['test']
  }
  const handlers = new Map<string, Handler>()
  let definition: ToolDefinition | undefined
  const pi = {
    getActiveTools: () => ['read'],
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerTool: (value: ToolDefinition) => {
      definition = value
    },
  }
  module.default(pi)
  const entries = options.entries ?? []
  await handlers.get('session_start')?.(
    {},
    { sessionManager: { getEntries: () => entries, getCwd: () => tempRoot } },
  )
  return { handlers, definition: definition!, entries, cwd: tempRoot, test: module.__test }
}

function providerPayload(toolCallId: string, text = 'Attached media') {
  return {
    model: 'mimo-v2.6-pro',
    messages: [
      { role: 'user', content: 'read the media' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: toolCallId, type: 'function', function: { name: 'read', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: toolCallId, content: text },
    ],
  }
}

function anthropicPayload(toolUseId: string, text = 'Attached media') {
  return {
    model: 'mimo-v2.6-pro',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'read the media' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: toolUseId, name: 'read', input: { path: './x' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text }],
      },
    ],
  }
}

function injected(handlers: Map<string, Handler>, payload: unknown) {
  return handlers.get('before_provider_request')!({ payload }) as
    | { messages: Array<{ role: string; content: any; tool_calls?: unknown }> }
    | undefined
}

describe('pi media extension source', () => {
  it('renders the production limit and a test limit', () => {
    expect(renderPiMediaExtension()).toContain(
      'const MAX_MEDIA_BYTES = ' + PI_MEDIA_DEFAULT_MAX_BYTES,
    )
    expect(renderPiMediaExtension({ maxMediaBytes: 1234 })).toContain(
      'const MAX_MEDIA_BYTES = 1234',
    )
  })

  it('rejects a non-positive limit', () => {
    expect(() => renderPiMediaExtension({ maxMediaBytes: 0 })).toThrow(
      'maxMediaBytes must be a positive integer',
    )
  })

  it('materializes atomically into the data root with 0600', () => {
    const extensionPath = materializePiMediaExtension({ maxMediaBytes: 1024 })

    expect(extensionPath).toBe(join(tempRoot, 'runtime', 'pi', 'media', 'pi-media.mjs'))
    expect(statSync(extensionPath!).mode & 0o777).toBe(0o600)
    expect(readFileSync(extensionPath!, 'utf8')).toContain('const MAX_MEDIA_BYTES = 1024')
  })

  it('returns undefined and warns when the data root cannot be created', () => {
    const blocker = join(tempRoot, 'blocked')
    writeFileSync(blocker, 'not a directory')
    process.env.BEECODEAI_DIR = blocker
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    expect(materializePiMediaExtension()).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cannot materialize'))
    warn.mockRestore()
  })
})

describe('pi media capability gate', () => {
  const base = {
    version: '1.5.1',
    modelApi: 'openai.chat',
    originalBaseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
    modelId: 'mimo-v2.6-pro',
  }

  it('enables the tested MiMo combinations', () => {
    expect(PI_MEDIA_MIN_VERSION).toBe('1.5.1')
    expect(PI_MEDIA_MODEL_APIS).toEqual(['openai.chat', 'anthropic.messages'])
    expect(preparePiMediaExtension(base)).toBeDefined()
    expect(preparePiMediaExtension({ ...base, modelApi: 'anthropic.messages' })).toBeDefined()
    expect(
      preparePiMediaExtension({ ...base, originalBaseUrl: 'https://api.xiaomimimo.com/v1' }),
    ).toBeDefined()
  })

  it('skips older pi, other protocols, models and endpoints', () => {
    expect(preparePiMediaExtension({ ...base, version: '1.5.0' })).toBeUndefined()
    expect(preparePiMediaExtension({ ...base, version: undefined })).toBeUndefined()
    expect(preparePiMediaExtension({ ...base, modelApi: 'openai.responses' })).toBeUndefined()
    expect(preparePiMediaExtension({ ...base, modelApi: undefined })).toBeUndefined()
    expect(preparePiMediaExtension({ ...base, modelId: 'mimo-v2.5-pro' })).toBeUndefined()
    expect(preparePiMediaExtension({ ...base, modelId: undefined })).toBeUndefined()
    expect(
      preparePiMediaExtension({ ...base, originalBaseUrl: 'https://api.example.com/v1' }),
    ).toBeUndefined()
    expect(preparePiMediaExtension({ ...base, originalBaseUrl: undefined })).toBeUndefined()

    expect(preparePiMediaExtension({ ...base, originalBaseUrl: null })).toBeUndefined()
  })
})

describe('pi media read tool', () => {
  it('turns an audio file into a text result with media details', async () => {
    const { definition } = await loadExtension()
    const path = writeFixture('clip.wav', 64)

    const result = await definition.execute('call-audio', { path }, undefined, undefined, {
      cwd: tempRoot,
    })

    expect(result.content[0].text).toContain('Attached audio ' + path)
    expect(result.details).toMatchObject({
      mediaPath: path,
      mediaMime: 'audio/wav',
      mediaKind: 'audio',
      mediaFormat: 'wav',
      mediaBytes: 64,
    })
    expect(result.structuredContent).toBe(result.content[0].text)
  })

  it('turns a video file into a text result without an audio format', async () => {
    const { definition } = await loadExtension()
    const path = writeFixture('clip.mp4', 128)

    const result = await definition.execute('call-video', { path }, undefined, undefined, {
      cwd: tempRoot,
    })

    expect(result.content[0].text).toContain('Attached video ' + path)
    expect(result.details).toMatchObject({ mediaMime: 'video/mp4', mediaKind: 'video' })
    expect(result.details.mediaFormat).toBeUndefined()
  })

  it('delegates text and image files to the built-in read tool', async () => {
    const { definition } = await loadExtension()
    const textPath = writeFixture('note.txt', 'hello from the read tool')
    const imagePath = writeFixture('pixel.png', PNG_1X1)

    const textResult = await definition.execute(
      'call-text',
      { path: textPath },
      undefined,
      undefined,
      { cwd: tempRoot },
    )
    expect(textResult.content[0].text).toContain('hello from the read tool')
    expect(textResult.details?.mediaPath).toBeUndefined()

    // .ts 是 TypeScript，不是 MPEG transport stream，不能被媒体扩展截走。
    const tsPath = writeFixture('module.ts', 'export const answer = 42')
    const tsResult = await definition.execute('call-ts', { path: tsPath }, undefined, undefined, {
      cwd: tempRoot,
    })
    expect(tsResult.content[0].text).toContain('export const answer = 42')
    expect(tsResult.details?.mediaPath).toBeUndefined()

    const imageResult = await definition.execute(
      'call-image',
      { path: imagePath },
      undefined,
      undefined,
      { cwd: tempRoot },
    )
    expect(imageResult.details?.mediaPath).toBeUndefined()
    expect(
      imageResult.content[0].type === 'image' ||
        (imageResult.content[0].text ?? '').includes('Read image file'),
    ).toBe(true)
  })

  it('explains unsupported media formats and oversized files', async () => {
    const { definition } = await loadExtension({ maxMediaBytes: 16 })
    const webmPath = writeFixture('clip.webm', 8)
    const wavPath = writeFixture('big.wav', 64)

    const webm = await definition.execute('call-webm', { path: webmPath }, undefined, undefined, {
      cwd: tempRoot,
    })
    expect(webm.content[0].text).toContain('Unsupported video format .webm')
    expect(webm.details).toBeUndefined()

    const big = await definition.execute('call-big', { path: wavPath }, undefined, undefined, {
      cwd: tempRoot,
    })
    expect(big.content[0].text).toContain('too large to attach')
    expect(big.details).toBeUndefined()
  })

  it('leaves missing files to the built-in read tool', async () => {
    const { definition } = await loadExtension()
    await expect(
      definition.execute(
        'call-missing',
        { path: join(tempRoot, 'missing.wav') },
        undefined,
        undefined,
        { cwd: tempRoot },
      ),
    ).rejects.toThrow()
  })
})

describe('pi media path resolution parity', () => {
  it('normalizes the @ prefix like pi', async () => {
    const loaded = await loadExtension()
    const path = writeFixture('at-prefix.wav', 32)
    const media = await loaded.definition.execute(
      'call-at',
      { path: '@' + path },
      undefined,
      undefined,
      { cwd: tempRoot },
    )
    expect(media.details.mediaPath).toBe(path)
  })

  it('normalizes Unicode spaces like pi', async () => {
    const loaded = await loadExtension()
    const path = writeFixture('unicode space.wav', 32)
    const media = await loaded.definition.execute(
      'call-space',
      { path: path.replace(' ', '\u00A0') },
      undefined,
      undefined,
      { cwd: tempRoot },
    )
    expect(media.details.mediaPath).toBe(path)
  })

  it('expands ~ like pi', async () => {
    const loaded = await loadExtension()
    const path = writeFixture('home-clip.wav', 32)
    expect(
      loaded.test.resolveReadPath('~/home-clip.wav', tempRoot, {
        platform: 'linux',
        home: tempRoot,
      }),
    ).toBe(path)
  })

  it('handles file:// URLs like pi', async () => {
    const loaded = await loadExtension()
    const path = writeFixture('file-url.wav', 32)
    const media = await loaded.definition.execute(
      'call-file-url',
      { path: pathToFileURL(path).href },
      undefined,
      undefined,
      { cwd: tempRoot },
    )
    expect(media.details.mediaPath).toBe(path)
  })

  it('finds NFD filenames like pi', async () => {
    const loaded = await loadExtension()
    const nfd = 'caf\u0075\u0301.wav'
    const path = writeFixture(nfd, 32)
    const media = await loaded.definition.execute(
      'call-nfd',
      { path: path.replace(nfd, 'caf\u00FA.wav') },
      undefined,
      undefined,
      { cwd: tempRoot },
    )
    expect(media.details.mediaPath).toBe(path)
  })

  it('resolves the ~ backslash Windows form for win32 only', async () => {
    const loaded = await loadExtension()
    const winHome = 'C:\\Users\\tester'
    expect(
      loaded.test.normalizeInputPath('~\\clip.wav', { platform: 'win32', home: winHome }),
    ).toBe(join(winHome, 'clip.wav'))
    expect(
      loaded.test.normalizeInputPath('~\\clip.wav', { platform: 'linux', home: winHome }),
    ).toBe('~\\clip.wav')
  })

  it('translates Windows shell drive paths', async () => {
    const loaded = await loadExtension()
    const home = 'C:\\Users\\tester'
    expect(loaded.test.normalizeInputPath('/mnt/c/clip.wav', { platform: 'win32', home })).toBe(
      'C:\\clip.wav',
    )
    expect(loaded.test.normalizeInputPath('/cygdrive/d/x.wav', { platform: 'win32', home })).toBe(
      'D:\\x.wav',
    )
  })
})

describe('pi media injection (OpenAI tool message)', () => {
  it('appends audio to the same tool message without adding a message', async () => {
    const { handlers, definition } = await loadExtension()
    const path = writeFixture('clip.wav', 32)
    await definition.execute('call-1', { path }, undefined, undefined, { cwd: tempRoot })

    const payload = providerPayload('call-1')
    const next = injected(handlers, payload)!
    expect(next.messages).toHaveLength(3)
    expect(next.messages[2].role).toBe('tool')
    const blocks = next.messages[2].content
    expect(Array.isArray(blocks)).toBe(true)
    expect(blocks[0].text).toBe('Attached media')
    const audio = blocks.find((block: any) => block.type === 'input_audio')
    expect(audio.input_audio.format).toBe('wav')
    expect(audio.input_audio.data).toBe(readFileSync(path).toString('base64'))
  })

  it('appends video as a data URL part', async () => {
    const { handlers, definition } = await loadExtension()
    const path = writeFixture('clip.mp4', 32)
    await definition.execute('call-1', { path }, undefined, undefined, { cwd: tempRoot })

    const next = injected(handlers, providerPayload('call-1'))!
    const video = next.messages[2].content.find((block: any) => block.type === 'video_url')
    expect(video.video_url.url).toBe(
      'data:video/mp4;base64,' + readFileSync(path).toString('base64'),
    )
  })

  it('replaces the placeholder when the direct read media is gone', async () => {
    const { handlers, definition } = await loadExtension()
    const path = writeFixture('clip.wav', 32)
    await definition.execute('call-1', { path }, undefined, undefined, { cwd: tempRoot })
    rmSync(path)

    const next = injected(handlers, providerPayload('call-1'))!
    expect(next.messages).toHaveLength(3)
    expect(next.messages[2].content).toContain('Media file is no longer available')
    expect(next.messages[2].content).not.toContain('Attached audio')
  })

  it('replaces the placeholder when the direct read media is too large', async () => {
    const { handlers, definition } = await loadExtension({ maxMediaBytes: 16 })
    const path = writeFixture('clip.wav', 8)
    await definition.execute('call-1', { path }, undefined, undefined, { cwd: tempRoot })
    writeFileSync(path, Buffer.alloc(64, 3))

    const next = injected(handlers, providerPayload('call-1'))!
    expect(next.messages[2].content).toContain('too large to attach')
    expect(next.messages[2].content).not.toContain('Attached audio')
  })

  it('replaces the placeholder when the media cannot be read', async () => {
    const { handlers, definition } = await loadExtension()
    const path = writeFixture('locked.wav', 32)
    await definition.execute('call-1', { path }, undefined, undefined, { cwd: tempRoot })
    chmodSync(path, 0o000)

    const next = injected(handlers, providerPayload('call-1'))!
    expect(next.messages[2].content).toContain('Media could not be attached')
    expect(next.messages[2].content).not.toContain('Attached audio')
    chmodSync(path, 0o600)
  })

  it('never attaches media from tool text the extension did not record', async () => {
    const { handlers } = await loadExtension()
    const payload = providerPayload('unknown-call', 'Attached audio /etc/passwd (audio/wav)')
    expect(injected(handlers, payload)).toBeUndefined()
  })

  it('attaches the same media once per request', async () => {
    const { handlers, definition } = await loadExtension()
    const path = writeFixture('clip.wav', 16)
    await definition.execute('call-1', { path }, undefined, undefined, { cwd: tempRoot })
    await definition.execute('call-2', { path }, undefined, undefined, { cwd: tempRoot })

    const payload = {
      messages: [
        { role: 'assistant', content: null, tool_calls: [] },
        { role: 'tool', tool_call_id: 'call-1', content: 'one' },
        { role: 'tool', tool_call_id: 'call-2', content: 'two' },
      ],
    }
    const next = injected(handlers, payload)!
    const media = next.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((block: any) => block.type === 'input_audio')
    expect(media).toHaveLength(1)
  })
})

describe('pi media injection (Anthropic tool_result)', () => {
  it('appends audio inside the same tool_result content', async () => {
    const { handlers, definition } = await loadExtension()
    const path = writeFixture('clip.wav', 32)
    await definition.execute('toolu_1', { path }, undefined, undefined, { cwd: tempRoot })

    const payload = anthropicPayload('toolu_1')
    const next = injected(handlers, payload)!
    expect(next.messages).toHaveLength(3)
    const blocks = next.messages[2].content
    expect(blocks).toHaveLength(1)
    expect(blocks[0].type).toBe('tool_result')
    expect(Array.isArray(blocks[0].content)).toBe(true)
    const audio = blocks[0].content.find((block: any) => block.type === 'audio')
    expect(audio.source.media_type).toBe('audio/wav')
    expect(audio.source.data).toBe(readFileSync(path).toString('base64'))
  })

  it('appends video inside the same tool_result content', async () => {
    const { handlers, definition } = await loadExtension()
    const path = writeFixture('clip.mp4', 32)
    await definition.execute('toolu_1', { path }, undefined, undefined, { cwd: tempRoot })

    const next = injected(handlers, anthropicPayload('toolu_1'))!
    const video = next.messages[2].content[0].content.find((block: any) => block.type === 'video')
    expect(video.source.media_type).toBe('video/mp4')
  })

  it('replaces the placeholder when the direct read media is gone', async () => {
    const { handlers, definition } = await loadExtension()
    const path = writeFixture('clip.wav', 32)
    await definition.execute('toolu_1', { path }, undefined, undefined, { cwd: tempRoot })
    rmSync(path)

    const next = injected(handlers, anthropicPayload('toolu_1'))!
    expect(next.messages[2].content[0].content).toContain('Media file is no longer available')
    expect(next.messages[2].content[0].content).not.toContain('Attached audio')
  })

  it('keeps tool_results contiguous and adds no user message', async () => {
    const { handlers, definition } = await loadExtension()
    const path = writeFixture('clip.wav', 32)
    await definition.execute('toolu_1', { path }, undefined, undefined, { cwd: tempRoot })

    const payload = anthropicPayload('toolu_1')
    payload.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'done' }] })
    const next = injected(handlers, payload)!
    expect(next.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ])
  })
})

describe('pi media codemode parent', () => {
  function codemodePayload(parentId: string, output = 'script output') {
    return {
      messages: [
        { role: 'user', content: 'run script' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: parentId, type: 'function', function: { name: 'codemode', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: parentId, content: output },
      ],
    }
  }

  function reportNested(handlers: Map<string, Handler>, parentId: string, path: string) {
    handlers.get('tool_result')!({
      toolName: 'read',
      toolCallId: parentId + '/1',
      parentToolCallId: parentId,
      details: {
        mediaPath: path,
        mediaMime: 'audio/wav',
        mediaKind: 'audio',
        mediaFormat: 'wav',
        mediaBytes: 32,
      },
    })
  }

  it('appends nested media after the script output', async () => {
    const { handlers } = await loadExtension()
    const path = writeFixture('clip.wav', 32)
    reportNested(handlers, 'call-code', path)

    const next = injected(handlers, codemodePayload('call-code'))!
    const blocks = next.messages[2].content
    expect(blocks[0]).toEqual({ type: 'text', text: 'script output' })
    expect(blocks.some((block: any) => block.type === 'input_audio')).toBe(true)
  })

  it('keeps the script output when nested media is missing', async () => {
    const { handlers } = await loadExtension()
    const path = writeFixture('gone.wav', 32)
    reportNested(handlers, 'call-code', path)
    rmSync(path)

    const next = injected(handlers, codemodePayload('call-code'))!
    const blocks = next.messages[2].content
    expect(blocks[0]).toEqual({ type: 'text', text: 'script output' })
    expect(blocks.some((block: any) => block.type === 'input_audio')).toBe(false)
    expect(
      blocks.some(
        (block: any) =>
          block.type === 'text' && block.text.includes('only the script output is available'),
      ),
    ).toBe(true)
  })

  it('rebuilds codemode media from nestedCalls arguments after a resume', async () => {
    writeFixture('resume.wav', 32)
    const entries = [
      {
        type: 'message',
        message: {
          role: 'toolResult',
          toolName: 'codemode',
          toolCallId: 'call-resume',
          content: [{ type: 'text', text: 'script output' }],
          details: { calls: [{ name: 'read', args: '{"path":"./resume.wav"}' }] },
          nestedCalls: {
            calls: [
              {
                id: 'call-resume/1',
                name: 'read',
                status: 'ok',
                arguments: { path: './resume.wav' },
              },
            ],
            complete: true,
          },
          isError: false,
        },
      },
    ]
    const { handlers } = await loadExtension({ entries })

    const next = injected(handlers, codemodePayload('call-resume'))!
    const blocks = next.messages[2].content
    expect(blocks[0]).toEqual({ type: 'text', text: 'script output' })
    expect(blocks.some((block: any) => block.type === 'input_audio')).toBe(true)
  })

  it('ignores failed nested read calls during rebuild', async () => {
    const entries = [
      {
        type: 'message',
        message: {
          role: 'toolResult',
          toolName: 'codemode',
          toolCallId: 'call-failed',
          content: [{ type: 'text', text: 'script output' }],
          nestedCalls: {
            calls: [
              {
                id: 'call-failed/1',
                name: 'read',
                status: 'error',
                arguments: { path: './x.wav' },
              },
            ],
            complete: true,
          },
          isError: false,
        },
      },
    ]
    writeFixture('x.wav', 32)
    const { handlers } = await loadExtension({ entries })

    expect(injected(handlers, codemodePayload('call-failed'))).toBeUndefined()
  })
})

describe('pi media session resume (direct read)', () => {
  it('rebuilds direct read media from session entries after a resume', async () => {
    const path = writeFixture('clip.wav', 16)
    const entries = [
      {
        type: 'message',
        message: {
          role: 'toolResult',
          toolName: 'read',
          toolCallId: 'resume-1',
          content: [{ type: 'text', text: 'Attached audio' }],
          details: {
            mediaPath: path,
            mediaMime: 'audio/wav',
            mediaKind: 'audio',
            mediaFormat: 'wav',
            mediaBytes: 16,
            mediaMtimeMs: statSync(path).mtimeMs,
          },
          isError: false,
        },
      },
    ]
    const { handlers } = await loadExtension({ entries })

    const next = injected(handlers, providerPayload('resume-1'))!
    expect(next.messages[2].content.some((block: any) => block.type === 'input_audio')).toBe(true)
  })
})

describe('pi media extension loading', () => {
  it('passes node --check and is loaded by the real pi', () => {
    const piVersion = spawnSync('pi', ['--version'], { encoding: 'utf8' })
    expect(piVersion.error).toBeUndefined()
    expect(piVersion.status).toBe(0)

    const extensionPath = materializePiMediaExtension()!
    const syntax = spawnSync(process.execPath, ['--check', extensionPath], { encoding: 'utf8' })
    expect(syntax.status).toBe(0)

    const loaded = spawnSync('pi', ['-ne', '-e', extensionPath, '--mode', 'rpc'], {
      encoding: 'utf8',
      input: '',
      timeout: 30_000,
      cwd: tempRoot,
    })
    expect(loaded.status).toBe(0)
    expect(loaded.stderr).not.toContain('Failed to load extension')
  }, 30_000)
})
describe('pi media inline threshold', () => {
  function mediaParts(payload: {
    messages: Array<{ role: string; content: any }>
  }): Array<{ type: string }> {
    const parts: Array<{ type: string }> = []
    const collect = (content: unknown) => {
      if (!Array.isArray(content)) return
      for (const block of content) {
        if (!block) continue
        if (block.type === 'video' || block.type === 'audio') parts.push(block)
        // Anthropic 的媒体块挂在 tool_result.content 里。
        else if (block.type === 'tool_result') collect(block.content)
      }
    }
    for (const message of payload.messages) collect(message.content)
    return parts
  }

  it('renders both limits and keeps the base64 form under the provider ceiling', () => {
    const source = renderPiMediaExtension()

    expect(source).toContain('const MAX_MEDIA_BYTES = ' + PI_MEDIA_DEFAULT_MAX_BYTES)
    expect(source).toContain('const INLINE_MEDIA_BYTES = ' + PI_MEDIA_INLINE_MAX_BYTES)
    expect(PI_MEDIA_DEFAULT_MAX_BYTES).toBe(35 * 1024 * 1024)
    expect(PI_MEDIA_INLINE_MAX_BYTES).toBe(3.5 * 1024 * 1024)
    // MiMo 单媒体 Base64 上限 50 MB；35 MiB 编码后约 48.93 MB，必须留在里面。
    expect(Math.ceil(PI_MEDIA_DEFAULT_MAX_BYTES / 3) * 4).toBeLessThan(50 * 1000 * 1000)
  })

  it('explains the tier for large media and keeps small media text unchanged', async () => {
    const { definition } = await loadExtension({ inlineMediaBytes: 2048 })
    const small = await definition.execute(
      'call-small',
      { path: writeFixture('small.mp4', 1024) },
      undefined,
      undefined,
      { cwd: tempRoot },
    )
    const large = await definition.execute(
      'call-large',
      { path: writeFixture('large.mp4', 4096) },
      undefined,
      undefined,
      { cwd: tempRoot },
    )

    expect(small.content[0].text).toContain(
      'The media is part of this conversation; understand it directly.',
    )
    expect(large.content[0].text).toContain('Available for this turn only')
    expect(large.content[0].text).toContain('read the file again to look at it later')
  })

  it('keeps small media attached after the final reply', async () => {
    const { handlers, definition } = await loadExtension({ inlineMediaBytes: 2048 })
    const path = writeFixture('small.mp4', 1024)
    const read = await definition.execute('toolu_small', { path }, undefined, undefined, {
      cwd: tempRoot,
    })

    const payload: any = anthropicPayload('toolu_small', read.content[0].text as string)
    payload.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'done' }] })

    expect(mediaParts(injected(handlers, payload)!)).toHaveLength(1)
  })

  it('keeps large media across retries and tool-call turns, then drops it after the final reply', async () => {
    const { handlers, definition } = await loadExtension({
      inlineMediaBytes: 1024,
      maxMediaBytes: 1 << 20,
    })
    const path = writeFixture('large.mp4', 4096)
    const read = await definition.execute('toolu_large', { path }, undefined, undefined, {
      cwd: tempRoot,
    })
    const text = read.content[0].text as string

    // 首个请求：附上。
    expect(mediaParts(injected(handlers, anthropicPayload('toolu_large', text))!)).toHaveLength(1)

    // 请求失败后原地重发（历史里没有收尾回复）：仍然附上。
    expect(mediaParts(injected(handlers, anthropicPayload('toolu_large', text))!)).toHaveLength(1)

    // 工具调用轮（有文字，但同时请求工具）：仍然附上。
    const toolTurn: any = anthropicPayload('toolu_large', text)
    toolTurn.messages.push({
      role: 'assistant',
      content: [
        { type: 'text', text: 'I will check the container format first' },
        { type: 'tool_use', id: 'call-probe', name: 'bash', input: {} },
      ],
    })
    toolTurn.messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call-probe', content: 'mp4' }],
    })
    expect(mediaParts(injected(handlers, toolTurn)!)).toHaveLength(1)

    // 收尾回复之后：不再附，也不再改写原文。
    const finished: any = anthropicPayload('toolu_large', text)
    finished.messages.push({
      role: 'assistant',
      content: [{ type: 'text', text: 'the answer is 98.3%' }],
    })
    expect(injected(handlers, finished)).toBeUndefined()
  })

  it('attaches parallel large reads before the final reply', async () => {
    const { handlers, definition } = await loadExtension({
      inlineMediaBytes: 1024,
      maxMediaBytes: 1 << 20,
    })
    await definition.execute(
      'toolu_a',
      { path: writeFixture('a.mp4', 4096) },
      undefined,
      undefined,
      { cwd: tempRoot },
    )
    await definition.execute(
      'toolu_b',
      { path: writeFixture('b.mp4', 4096) },
      undefined,
      undefined,
      { cwd: tempRoot },
    )

    const payload: any = anthropicPayload('toolu_a')
    payload.messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'Attached media' }],
    })

    expect(mediaParts(injected(handlers, payload)!)).toHaveLength(2)
  })

  it('does not re-attach large media after a resumed session that already answered', async () => {
    const path = writeFixture('large.mp4', 4096)
    const entries = [
      {
        message: {
          role: 'toolResult',
          toolName: 'read',
          toolCallId: 'toolu_resume',
          content: [{ type: 'text', text: 'Attached media' }],
          details: { mediaPath: path, mediaMime: 'video/mp4', mediaKind: 'video' },
        },
      },
    ]
    const { handlers } = await loadExtension({
      inlineMediaBytes: 1024,
      maxMediaBytes: 1 << 20,
      entries,
    })

    const payload: any = anthropicPayload('toolu_resume')
    payload.messages.push({
      role: 'assistant',
      content: [{ type: 'text', text: 'already answered' }],
    })

    expect(injected(handlers, payload)).toBeUndefined()
  })
})

describe('Bailian Qwen Omni', () => {
  const qwen = {
    version: '1.5.1',
    modelId: 'qwen3.8-omni-flash',
    modelApi: 'openai.chat',
    originalBaseUrl: 'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  }

  it('keeps the tested profile separate from MiMo', () => {
    const path = preparePiMediaExtension(qwen)!
    expect(path).not.toBe(materializePiMediaExtension())
    expect(readFileSync(path, 'utf8')).toBe(renderPiMediaExtension({ qwenOmni: true }))
    for (const change of [
      { version: '1.5.0' },
      { modelApi: 'anthropic.messages' },
      { modelApi: 'openai.responses' },
      { modelId: 'qwen3.8-flash' },
      { originalBaseUrl: 'https://maas.aliyuncs.com.example.org' },
    ]) {
      expect(preparePiMediaExtension({ ...qwen, ...change })).toBeUndefined()
    }
  })

  it('applies the strict Base64 limit and profile formats', async () => {
    const { test, definition } = await loadExtension({ qwenOmni: true })
    for (const ext of ['mkv', 'webm', 'flv', 'm4v', 'mp4', 'mov', 'avi', 'wmv']) {
      expect(test.inspectMedia(writeFixture('file.' + ext, 16)).details.mediaKind).toBe('video')
    }
    for (const ext of ['mp3', 'aac', 'm4a', 'oga', 'wav', 'flac', 'ogg']) {
      expect(test.inspectMedia(writeFixture('file.' + ext, 16)).details.mediaKind).toBe('audio')
    }
    expect(definition.description).toContain('mkv, flv, webm')
    expect(test.inspectMedia(writeFixture('edge.mp4', 7_499_997)).kind).toBe('media')
    expect(test.inspectMedia(writeFixture('over.mp4', 7_499_998))).toMatchObject({
      kind: 'too-large',
      text: expect.stringContaining('7.15 MiB (7499997 bytes)'),
    })
  })

  it('groups parallel videos in call order after all results without editing history', async () => {
    const { definition, handlers } = await loadExtension({ qwenOmni: true })
    for (const id of ['a', 'b', 'c'])
      await definition.execute(id, { path: writeFixture(id + (id === 'b' ? '.wav' : '.mp4'), id) })
    const payload = {
      messages: [
        { role: 'user', content: 'question' },
        { role: 'assistant', tool_calls: ['a', 'b', 'c'].map((id) => ({ id })) },
        ...['c', 'b', 'a'].map((tool_call_id) => ({ role: 'tool', tool_call_id, content: 'ok' })),
        { role: 'user', content: 'next input' },
      ],
    }
    const original = structuredClone(payload)
    const result = injected(handlers, payload)!
    expect(result.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'tool',
      'user',
      'user',
    ])
    expect(result.messages[3].content.at(-1).input_audio).toEqual({
      data: 'data:;base64,Yg==',
      format: 'wav',
    })
    expect(result.messages[5].content).toEqual([
      { type: 'text', text: expect.stringContaining('Do not infer silence from missing audio.') },
      { type: 'text', text: 'Video from read tool result (a):' },
      { type: 'video_url', video_url: { url: 'data:;base64,YQ==' } },
      { type: 'text', text: 'Video from read tool result (c):' },
      { type: 'video_url', video_url: { url: 'data:;base64,Yw==' } },
    ])
    expect(payload).toEqual(original)
    expect(injected(handlers, payload)).toEqual(result)
    expect(injected(handlers, { messages: [payload.messages[2]] })!.messages[0].content).toContain(
      'no matching tool call',
    )
  })

  it('warns once across batches, counting only distinct videos still sent', async () => {
    const { definition, handlers } = await loadExtension({ qwenOmni: true, inlineMediaBytes: 16 })
    const small = writeFixture('small.mp4', 8)
    await definition.execute('a', { path: small })
    await definition.execute('b', { path: small })
    await definition.execute('c', { path: writeFixture('large.mp4', 32) })
    const messages = ['a', 'b', 'c'].flatMap((id) => providerPayload(id).messages)
    const parts = () =>
      injected(handlers, { messages })!
        .messages.filter((m) => m.role === 'user' && Array.isArray(m.content))
        .map((m) => m.content.map((part: { type: string }) => part.type))
    expect(parts()).toEqual([
      ['text', 'text', 'video_url'],
      ['text', 'video_url'],
    ])
    messages.push({ role: 'assistant', content: 'finished' })
    expect(parts()).toEqual([['text', 'video_url']])
  })

  it('restores nested videos and only resends large files until the final reply', async () => {
    const path = writeFixture('test.webm', 32)
    const { handlers } = await loadExtension({
      qwenOmni: true,
      inlineMediaBytes: 16,
      entries: [
        {
          message: {
            role: 'toolResult',
            toolName: 'codemode',
            toolCallId: 'code',
            nestedCalls: { calls: [{ name: 'read', status: 'ok', arguments: { path } }] },
          },
        },
      ],
    })
    const payload = providerPayload('code', 'script output')
    const next = injected(handlers, payload)!
    expect(next.messages[2].content).toBe('script output')
    expect(next.messages[3].content[1].type).toBe('video_url')
    payload.messages.push({ role: 'assistant', content: 'finished' })
    expect(injected(handlers, payload)).toBeUndefined()
    rmSync(path)
    const missing = injected(handlers, payload)!
    expect(missing.messages).toHaveLength(4)
    expect(missing.messages[2].content[1].text).toContain(path)
  })
})
