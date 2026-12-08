import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/run-cli'
import { testContext } from './run-cli-test-helpers'

const tempDir = join('tmp', 'cli-comment-attach-test')
const ATTACH_HINT =
  "--attach 的值必须是一个 Markdown 链接或图片，地址写本地文件，例如：'[标题](./tmp/file.md)'"

interface UploadedResult {
  attachmentRef: string
  filename: string
  mediaType: string
}

function runCommentAttach(
  argv: string[],
  options: {
    upload?: (form: FormData) => UploadedResult | Response
    comment?: (body: unknown) => unknown | Response
    unread?: Record<string, unknown>
  } = {},
) {
  const uploads: FormData[] = []
  const requests: { url: string; body: unknown }[] = []
  return runCli({
    argv,
    env: { BEECODEAI_SESSION_CONTEXT: testContext },
    cwd: tempDir,
    attachmentFetch: async (_input, init) => {
      const form = init?.body as unknown as FormData
      uploads.push(form)
      const routed = options.upload?.(form) ?? {
        attachmentRef: 'mention://attachment/101.md',
        filename: 'report.md',
        mediaType: 'text/markdown',
      }
      if (routed instanceof Response) return routed
      return Response.json(routed)
    },
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const type = request.headers.get('content-type') ?? ''
      const body = type.includes('application/json') ? await request.json() : undefined
      requests.push({ url: request.url, body })
      if (request.url.includes('daemon/session/readUnread'))
        return Response.json(options.unread ?? { count: 0 })
      const routed = options.comment?.(body) ?? { id: 12, taskId: 1019 }
      if (routed instanceof Response) return routed
      return Response.json(routed)
    },
  }).then((result) => ({ result, uploads, requests }))
}

function bodyOf(requests: { url: string; body: unknown }[]): Record<string, unknown> {
  const request = requests.find((item) => item.url.includes('comment/create'))
  expect(request).toBeDefined()
  return request?.body as Record<string, unknown>
}

function commentCreated(requests: { url: string }[]): boolean {
  return requests.some((request) => request.url.includes('comment/create'))
}

function readUnreadCalled(requests: { url: string }[]): boolean {
  return requests.some((request) => request.url.includes('readUnread'))
}

/** 建一个临时文件并返回它的 Markdown 链接值。 */
function writeFileWithValue(name: string, content = 'x'): { path: string; value: string } {
  mkdirSync(tempDir, { recursive: true })
  const path = join(tempDir, name)
  writeFileSync(path, content)
  return { path, value: `[${name}](${path})` }
}

describe('comment create --attach', () => {
  afterEach(() => rmSync(tempDir, { recursive: true, force: true }))

  it('uploads the file and appends a link reference to the comment body', async () => {
    const { path } = writeFileWithValue('report.md', 'doc')
    const { result, uploads, requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--content',
      'TL;DR',
      '--attach',
      `[完整提案](${path})`,
    ])

    expect(result.exitCode).toBe(0)
    expect(uploads).toHaveLength(1)
    const firstUpload = uploads[0]
    if (!firstUpload) throw new Error('upload request missing')
    expect(firstUpload.get('taskId')).toBe('1019')
    expect((firstUpload.get('file') as File).name).toBe('report.md')
    expect(bodyOf(requests).content).toBe('TL;DR\n\n[完整提案](mention://attachment/101.md)')
  })

  it('renders an image reference when the value is an image', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'shot.png')
    writeFileSync(path, 'png')
    const { requests } = await runCommentAttach(
      [
        'comment',
        'create',
        '--task-id',
        '1019',
        '--content',
        '截图',
        '--attach',
        `![登录页](${path})`,
      ],
      {
        upload: () => ({
          attachmentRef: 'mention://attachment/102.png',
          filename: 'shot.png',
          mediaType: 'image/png',
        }),
      },
    )

    expect(bodyOf(requests).content).toBe('截图\n\n![登录页](mention://attachment/102.png)')
  })

  it("keeps the user's link form even when the uploaded file is an image", async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'shot.png')
    writeFileSync(path, 'png')
    const { requests } = await runCommentAttach(
      [
        'comment',
        'create',
        '--task-id',
        '1019',
        '--content',
        '截图',
        '--attach',
        `[截图](${path})`,
      ],
      {
        upload: () => ({
          attachmentRef: 'mention://attachment/102.png',
          filename: 'shot.png',
          mediaType: 'image/png',
        }),
      },
    )

    expect(bodyOf(requests).content).toBe('截图\n\n[截图](mention://attachment/102.png)')
  })

  it('accepts angle-bracketed paths that contain spaces', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'a b.png')
    writeFileSync(path, 'png')
    const { uploads, requests } = await runCommentAttach(
      ['comment', 'create', '--task-id', '1019', '--content', 'x', '--attach', `![图](<${path}>)`],
      {
        upload: () => ({
          attachmentRef: 'mention://attachment/105.png',
          filename: 'a b.png',
          mediaType: 'image/png',
        }),
      },
    )

    expect(uploads).toHaveLength(1)
    expect(bodyOf(requests).content).toBe('x\n\n![图](mention://attachment/105.png)')
  })

  it('keeps attachment order and escapes link text', async () => {
    mkdirSync(tempDir, { recursive: true })
    const first = join(tempDir, 'a[1].md')
    const second = join(tempDir, 'b.png')
    writeFileSync(first, 'a')
    writeFileSync(second, 'b')
    const { requests } = await runCommentAttach(
      [
        'comment',
        'create',
        '--task-id',
        '1019',
        '--content',
        'TL;DR',
        '--attach',
        `[a\\[1\\].md](${first})`,
        '--attach',
        `![b.png](${second})`,
      ],
      {
        upload: (form) => {
          const name = (form.get('file') as File).name
          return name === 'b.png'
            ? {
                attachmentRef: 'mention://attachment/104.png',
                filename: name,
                mediaType: 'image/png',
              }
            : {
                attachmentRef: 'mention://attachment/103.md',
                filename: name,
                mediaType: 'text/markdown',
              }
        },
      },
    )

    expect(bodyOf(requests).content).toBe(
      'TL;DR\n\n[a\\[1\\].md](mention://attachment/103.md)\n![b.png](mention://attachment/104.png)',
    )
  })

  it('uses the attachment references as the body when content is empty', async () => {
    const { value } = writeFileWithValue('report.md', 'doc')
    const { requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--attach',
      value,
    ])

    expect(bodyOf(requests).content).toBe('[report.md](mention://attachment/101.md)')
  })

  it('reads the body from --content-file and appends the reference', async () => {
    mkdirSync(tempDir, { recursive: true })
    const bodyPath = join(tempDir, 'body.md')
    writeFileSync(bodyPath, '正文\n')
    const { value } = writeFileWithValue('report.md', 'doc')
    const { requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--content-file',
      bodyPath,
      '--attach',
      value,
    ])

    expect(bodyOf(requests).content).toBe('正文\n\n[report.md](mention://attachment/101.md)')
    expect(readFileSync(bodyPath, 'utf8')).toBe('正文\n')
  })

  it('drops the markdown title and ignores surrounding text', async () => {
    const { path } = writeFileWithValue('report.md', 'doc')
    const { requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--attach',
      `见 [验收文档](${path} "标题")`,
    ])

    expect(bodyOf(requests).content).toBe('[验收文档](mention://attachment/101.md)')
  })

  it('falls back to the uploaded filename for an empty label', async () => {
    const { path } = writeFileWithValue('report.md', 'doc')
    const { requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--attach',
      `[](${path})`,
    ])

    expect(bodyOf(requests).content).toBe('[report.md](mention://attachment/101.md)')
  })

  it('fails before comment/create when upload fails', async () => {
    const { value } = writeFileWithValue('large.bin')
    const { result, requests } = await runCommentAttach(
      ['comment', 'create', '--task-id', '1019', '--content', 'x', '--attach', value],
      {
        upload: () =>
          new Response(JSON.stringify({ code: 'PayloadTooLarge', message: 'too large' }), {
            status: 413,
          }),
      },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('长期附件最大 10 MiB')
    expect(result.stderr).toContain('workfile')
    expect(commentCreated(requests)).toBe(false)
  })

  it('propagates a comment failure after a successful upload', async () => {
    const { value } = writeFileWithValue('report.md', 'doc')
    const { result, uploads } = await runCommentAttach(
      [
        'comment',
        'create',
        '--task-id',
        '1019',
        '--workflow-action',
        'proposal',
        '--content',
        '提案 @boss',
        '--attach',
        value,
      ],
      {
        comment: () =>
          new Response(
            JSON.stringify({ code: 'InvalidParams', message: '提案/验收必须带至少一个附件' }),
            { status: 400 },
          ),
      },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('提案/验收必须带至少一个附件')
    expect(uploads).toHaveLength(1)
  })

  it('holds the comment before upload and reports pending attachments', async () => {
    const { value } = writeFileWithValue('report.md', 'doc')
    const { result, uploads } = await runCommentAttach(
      ['--json', 'comment', 'create', '--task-id', '1019', '--content', '正文', '--attach', value],
      { unread: { count: 1, text: '你有一条更新', throughEventId: 123 } },
    )

    expect(result.exitCode).toBe(0)
    expect(uploads).toHaveLength(0)
    const held = JSON.parse(result.stdout) as Record<string, unknown>
    expect(held.status).toBe('held')
    expect(held.attachmentArgs).toEqual([value])
    expect(String(held.hint)).toContain('重发时带上同样的 --attach')
    expect(readFileSync(resolve(tempDir, 'tmp', 'held-reply-1019.md'), 'utf8')).toBe('正文')
  })

  it('passes workflow actions through unchanged', async () => {
    const { value } = writeFileWithValue('report.md', 'doc')
    const { requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--workflow-action',
      'proposal',
      '--content',
      '提案 @boss',
      '--attach',
      value,
    ])

    const body = bodyOf(requests)
    expect(body.workflowAction).toBe('proposal')
    expect(body.content).toBe('提案 @boss\n\n[report.md](mention://attachment/101.md)')
  })

  it.each([
    ['a bare local path', join(tempDir, 'report.md')],
    ['the old path=label form', `${join(tempDir, 'report.md')}=完整提案`],
    ['an empty value', ''],
    ['two links in one value', `[a](${join(tempDir, 'a.md')}) [b](${join(tempDir, 'b.md')})`],
  ])('rejects %s before uploading or commenting', async (_name, value) => {
    mkdirSync(tempDir, { recursive: true })
    const { result, uploads, requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--content',
      'x',
      '--attach',
      value,
    ])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(ATTACH_HINT)
    expect(uploads).toHaveLength(0)
    expect(commentCreated(requests)).toBe(false)
  })

  it('rejects a bad value before the reply barrier reads unread events', async () => {
    mkdirSync(tempDir, { recursive: true })
    const { result, uploads, requests } = await runCommentAttach(
      [
        'comment',
        'create',
        '--task-id',
        '1019',
        '--content',
        'x',
        '--attach',
        join(tempDir, 'report.md'),
      ],
      { unread: { count: 1, text: '你有一条更新', throughEventId: 123 } },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(ATTACH_HINT)
    expect(uploads).toHaveLength(0)
    expect(readUnreadCalled(requests)).toBe(false)
    expect(commentCreated(requests)).toBe(false)
  })

  it('holds (instead of failing) when a valid value points at a missing file', async () => {
    mkdirSync(tempDir, { recursive: true })
    const value = `[报告](${join(tempDir, 'missing.md')})`
    const { result, uploads } = await runCommentAttach(
      ['--json', 'comment', 'create', '--task-id', '1019', '--content', '正文', '--attach', value],
      { unread: { count: 1, text: '你有一条更新', throughEventId: 123 } },
    )

    expect(result.exitCode).toBe(0)
    expect(uploads).toHaveLength(0)
    const held = JSON.parse(result.stdout) as Record<string, unknown>
    expect(held.status).toBe('held')
    expect(held.attachmentArgs).toEqual([value])
    expect(readFileSync(resolve(tempDir, 'tmp', 'held-reply-1019.md'), 'utf8')).toBe('正文')
  })

  it('rejects a missing file before uploading anything else', async () => {
    const { path } = writeFileWithValue('report.md', 'doc')
    const { result, uploads, requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--content',
      'x',
      '--attach',
      `[报告](${path})`,
      '--attach',
      `[缺失](${join(tempDir, 'missing.md')})`,
    ])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('ENOENT')
    expect(uploads).toHaveLength(0)
    expect(commentCreated(requests)).toBe(false)
  })

  it('rejects a directory through the shared upload check', async () => {
    mkdirSync(tempDir, { recursive: true })
    const directory = join(tempDir, 'folder')
    mkdirSync(directory, { recursive: true })
    const { result, uploads, requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--content',
      'x',
      '--attach',
      `[目录](${directory})`,
    ])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('附件必须是常规文件')
    expect(uploads).toHaveLength(0)
    expect(commentCreated(requests)).toBe(false)
  })

  it('uploads to the target task and skips the current-task reply barrier', async () => {
    const { value } = writeFileWithValue('report.md', 'doc')
    const { uploads, requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '2000',
      '--content',
      '跨任务',
      '--attach',
      value,
    ])

    expect(uploads[0]?.get('taskId')).toBe('2000')
    expect(bodyOf(requests).taskId).toBe(2000)
    expect(readUnreadCalled(requests)).toBe(false)
  })
})
