import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/run-cli'
import { testContext } from './run-cli-test-helpers'

const tempDir = join('tmp', 'cli-comment-attach-test')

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

describe('comment create --attach', () => {
  afterEach(() => rmSync(tempDir, { recursive: true, force: true }))

  it('uploads the file and appends a file reference to the comment body', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'report.md')
    writeFileSync(path, 'doc')
    const { result, uploads, requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--content',
      'TL;DR',
      '--attach',
      path,
    ])

    expect(result.exitCode).toBe(0)
    expect(uploads).toHaveLength(1)
    const firstUpload = uploads[0]
    if (!firstUpload) throw new Error('upload request missing')
    expect(firstUpload.get('taskId')).toBe('1019')
    expect((firstUpload.get('file') as File).name).toBe('report.md')
    expect(bodyOf(requests).content).toBe('TL;DR\n\n[report.md](mention://attachment/101.md)')
  })

  it('renders image attachments with the image markdown form', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'shot.png')
    writeFileSync(path, 'png')
    const { requests } = await runCommentAttach(
      ['comment', 'create', '--task-id', '1019', '--content', '截图', '--attach', path],
      {
        upload: () => ({
          attachmentRef: 'mention://attachment/102.png',
          filename: 'shot.png',
          mediaType: 'image/png',
        }),
      },
    )

    expect(bodyOf(requests).content).toBe('截图\n\n![shot.png](mention://attachment/102.png)')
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
        first,
        '--attach',
        second,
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
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'report.md')
    writeFileSync(path, 'doc')
    const { requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--attach',
      path,
    ])

    expect(bodyOf(requests).content).toBe('[report.md](mention://attachment/101.md)')
  })

  it('reads the body from --content-file and appends the reference', async () => {
    mkdirSync(tempDir, { recursive: true })
    const bodyPath = join(tempDir, 'body.md')
    const attachmentPath = join(tempDir, 'report.md')
    writeFileSync(bodyPath, '正文\n')
    writeFileSync(attachmentPath, 'doc')
    const { requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--content-file',
      bodyPath,
      '--attach',
      attachmentPath,
    ])

    expect(bodyOf(requests).content).toBe('正文\n\n[report.md](mention://attachment/101.md)')
    expect(readFileSync(bodyPath, 'utf8')).toBe('正文\n')
  })

  it('fails before comment/create when upload fails', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'large.bin')
    writeFileSync(path, 'x')
    const { result, requests } = await runCommentAttach(
      ['comment', 'create', '--task-id', '1019', '--content', 'x', '--attach', path],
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
    expect(requests.some((request) => request.url.includes('comment/create'))).toBe(false)
  })

  it('propagates a comment failure after a successful upload', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'report.md')
    writeFileSync(path, 'doc')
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
        path,
      ],
      {
        comment: () =>
          new Response(
            JSON.stringify({ code: 'InvalidParams', message: '提案/验收必须带至少一个附件' }),
            {
              status: 400,
            },
          ),
      },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('提案/验收必须带至少一个附件')
    expect(uploads).toHaveLength(1)
  })

  it('holds the comment before upload and reports pending attachments', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'report.md')
    writeFileSync(path, 'doc')
    const { result, uploads } = await runCommentAttach(
      ['--json', 'comment', 'create', '--task-id', '1019', '--content', '正文', '--attach', path],
      { unread: { count: 1, text: '你有一条更新', throughEventId: 123 } },
    )

    expect(result.exitCode).toBe(0)
    expect(uploads).toHaveLength(0)
    const held = JSON.parse(result.stdout) as Record<string, unknown>
    expect(held.status).toBe('held')
    expect(held.attachmentArgs).toEqual([path])
    expect(String(held.hint)).toContain('重发时带上同样的 --attach')
    expect(readFileSync(resolve(tempDir, 'tmp', 'held-reply-1019.md'), 'utf8')).toBe('正文')
  })

  it('passes workflow actions through unchanged', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'report.md')
    writeFileSync(path, 'doc')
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
      path,
    ])

    const body = bodyOf(requests)
    expect(body.workflowAction).toBe('proposal')
    expect(body.content).toBe('提案 @boss\n\n[report.md](mention://attachment/101.md)')
  })

  it('uses the label after = as link text and keeps the upload filename', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'report.md')
    writeFileSync(path, 'doc')
    const { uploads, requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--content',
      'TL;DR',
      '--attach',
      `${path}=验收文档`,
    ])

    const firstUpload = uploads[0]
    if (!firstUpload) throw new Error('upload request missing')
    expect((firstUpload.get('file') as File).name).toBe('report.md')
    expect(bodyOf(requests).content).toBe('TL;DR\n\n[验收文档](mention://attachment/101.md)')
  })

  it('uses the label for image alt text', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'shot.png')
    writeFileSync(path, 'png')
    const { requests } = await runCommentAttach(
      ['comment', 'create', '--task-id', '1019', '--content', '截图', '--attach', `${path}=登录页`],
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

  it('only splits at the first = so the label may contain =', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'report.md')
    writeFileSync(path, 'doc')
    const { requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--attach',
      `${path}=v=2`,
    ])

    expect(bodyOf(requests).content).toBe('[v=2](mention://attachment/101.md)')
  })

  it('escapes brackets in the label', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'report.md')
    writeFileSync(path, 'doc')
    const { requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--attach',
      `${path}=验收[1]`,
    ])

    expect(bodyOf(requests).content).toBe('[验收\\[1\\]](mention://attachment/101.md)')
  })

  it('falls back to the filename for an empty label', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'report.md')
    writeFileSync(path, 'doc')
    const { requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--attach',
      `${path}=`,
    ])

    expect(bodyOf(requests).content).toBe('[report.md](mention://attachment/101.md)')
  })

  it('rejects an empty path before uploading or creating the comment', async () => {
    mkdirSync(tempDir, { recursive: true })
    const { result, uploads, requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '1019',
      '--content',
      'x',
      '--attach',
      '=完整提案',
    ])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('--attach 缺少文件路径')
    expect(uploads).toHaveLength(0)
    expect(requests.some((request) => request.url.includes('comment/create'))).toBe(false)
  })

  it('rejects an empty path before the reply barrier reads unread events', async () => {
    mkdirSync(tempDir, { recursive: true })
    const { result, uploads, requests } = await runCommentAttach(
      ['comment', 'create', '--task-id', '1019', '--content', 'x', '--attach', '=完整提案'],
      { unread: { count: 1, text: '你有一条更新', throughEventId: 123 } },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('--attach 缺少文件路径')
    expect(uploads).toHaveLength(0)
    expect(requests.some((request) => request.url.includes('readUnread'))).toBe(false)
    expect(requests.some((request) => request.url.includes('comment/create'))).toBe(false)
  })

  it('keeps the raw --attach values in held output', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'report.md')
    writeFileSync(path, 'doc')
    const { result, uploads } = await runCommentAttach(
      [
        '--json',
        'comment',
        'create',
        '--task-id',
        '1019',
        '--content',
        '正文',
        '--attach',
        `${path}=完整提案`,
      ],
      { unread: { count: 1, text: '你有一条更新', throughEventId: 123 } },
    )

    expect(result.exitCode).toBe(0)
    expect(uploads).toHaveLength(0)
    const held = JSON.parse(result.stdout) as Record<string, unknown>
    expect(held.status).toBe('held')
    expect(held.attachmentArgs).toEqual([`${path}=完整提案`])
    expect(String(held.hint)).toContain('=完整提案')
  })

  it('keeps each label with its own attachment', async () => {
    mkdirSync(tempDir, { recursive: true })
    const first = join(tempDir, 'proposal.md')
    const second = join(tempDir, 'shot.png')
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
        `${first}=完整提案`,
        '--attach',
        `${second}=登录页`,
      ],
      {
        upload: (form) => {
          const name = (form.get('file') as File).name
          return name === 'shot.png'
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
      'TL;DR\n\n[完整提案](mention://attachment/103.md)\n![登录页](mention://attachment/104.png)',
    )
  })

  it('uploads to the target task and skips the current-task reply barrier', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'report.md')
    writeFileSync(path, 'doc')
    const { uploads, requests } = await runCommentAttach([
      'comment',
      'create',
      '--task-id',
      '2000',
      '--content',
      '跨任务',
      '--attach',
      path,
    ])

    expect(uploads[0]?.get('taskId')).toBe('2000')
    expect(bodyOf(requests).taskId).toBe(2000)
    expect(requests.some((request) => request.url.includes('readUnread'))).toBe(false)
  })
})
