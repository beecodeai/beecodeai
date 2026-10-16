import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_OFFICE_PREVIEW_SIZE,
  MAX_TEXT_PREVIEW_SIZE,
  useTextAttachment,
} from '@/components/attachment-preview/use-text-attachment'
import { SdkError } from '@/lib/sdk/errors.js'

const attachmentRef = 'mention://attachment/1.txt'
const workfileRef = 'mention://workfile/12/345.md'
const accessUrl = 'https://server.test/api/file/access/abc?accessToken=1.sig'

const { mockCreateAccessUrl, mockGetMetadata, mockReadAccess } = vi.hoisted(() => ({
  mockCreateAccessUrl: vi.fn(),
  mockGetMetadata: vi.fn(),
  mockReadAccess: vi.fn(),
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      createAccessUrl: mockCreateAccessUrl,
      getMetadata: mockGetMetadata,
      readAccess: mockReadAccess,
    },
  }),
}))

const onClose = vi.fn()

function metadata(mediaType: string, sizeBytes = 0, filename = 'file') {
  return { mediaType, sizeBytes, filename }
}

describe('useTextAttachment', () => {
  beforeEach(() => {
    mockCreateAccessUrl.mockReset().mockResolvedValue({ accessPath: accessUrl })
    mockGetMetadata.mockReset()
    mockReadAccess.mockReset()
    onClose.mockClear()
  })

  it('fetches metadata then streams the text body over GET', async () => {
    mockGetMetadata.mockResolvedValue(metadata('text/plain', 13, 'note.txt'))
    mockReadAccess.mockResolvedValue(new Response('hello preview'))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(mockCreateAccessUrl).toHaveBeenCalledExactlyOnceWith(attachmentRef)
    expect(mockGetMetadata).toHaveBeenCalledExactlyOnceWith(attachmentRef)
    expect(mockReadAccess).toHaveBeenCalledWith(accessUrl, expect.anything())
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'text',
      content: 'hello preview',
    })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('derives markdown disposition from text/markdown metadata', async () => {
    mockGetMetadata.mockResolvedValue(metadata('text/markdown; charset=utf-8', 6))
    mockReadAccess.mockResolvedValue(new Response('# Doc'))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({ status: 'ready', disposition: 'markdown' })
  })

  it('closes the preview for external MIME responses without reading a body', async () => {
    mockGetMetadata.mockResolvedValue(metadata('application/zip', 8))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(result.current.status).toBe('loading')
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('hands external MIME responses to onExternal when provided', async () => {
    mockGetMetadata.mockResolvedValue(metadata('application/zip', 8))
    const onExternal = vi.fn()
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose, onExternal))

    await waitFor(() => expect(onExternal).toHaveBeenCalledWith(accessUrl))
    expect(onClose).toHaveBeenCalled()
    expect(result.current.status).toBe('loading')
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('returns the access URL for media MIME without a body request', async () => {
    mockGetMetadata.mockResolvedValue(metadata('video/mp4', 2048))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'media',
      mediaUrl: accessUrl,
      mediaType: 'video/mp4',
      fileSize: 2048,
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('treats audio MIME the same as video (media playback)', async () => {
    mockGetMetadata.mockResolvedValue(metadata('audio/mpeg', 4096))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'media',
      mediaUrl: accessUrl,
      mediaType: 'audio/mpeg',
      fileSize: 4096,
    })
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('returns the access URL for image MIME without a body request', async () => {
    mockGetMetadata.mockResolvedValue(metadata('image/svg+xml', 120))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'image',
      imageUrl: accessUrl,
      fileSize: 120,
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('returns the access URL for HTML without a body request', async () => {
    mockGetMetadata.mockResolvedValue(metadata('text/html; charset=utf-8', 2048))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'html',
      htmlUrl: accessUrl,
      fileSize: 2048,
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('returns the access URL for PDF without a body request', async () => {
    mockGetMetadata.mockResolvedValue(metadata('application/pdf', 4096))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'pdf',
      pdfUrl: accessUrl,
      fileSize: 4096,
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('returns the signed URL for Office MIME without reading a body', async () => {
    mockGetMetadata.mockResolvedValue(
      metadata('application/vnd.openxmlformats-officedocument.wordprocessingml.document', 1000),
    )
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'docx',
      officeUrl: accessUrl,
      fileSize: 1000,
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('maps xls / doc / pptx to their Office dispositions', async () => {
    const cases = [
      ['application/vnd.ms-excel', 'spreadsheet'],
      ['application/msword', 'doc'],
      ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
    ] as const
    for (const [mediaType, disposition] of cases) {
      mockGetMetadata.mockResolvedValue(metadata(mediaType, 100))
      const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))
      await waitFor(() => expect(result.current.status).toBe('ready'))
      expect(result.current).toMatchObject({
        status: 'ready',
        disposition,
        officeUrl: accessUrl,
      })
    }
  })

  it('maps csv / tsv to the delimited table disposition', async () => {
    for (const mediaType of [
      'text/csv; charset=utf-8',
      'text/tab-separated-values; charset=utf-8',
    ]) {
      mockGetMetadata.mockResolvedValue(metadata(mediaType, 100))
      const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))
      await waitFor(() => expect(result.current.status).toBe('ready'))
      expect(result.current).toMatchObject({
        status: 'ready',
        disposition: 'delimited',
        officeUrl: accessUrl,
      })
    }
  })

  it('maps ods / xlsb / xlsm to the spreadsheet disposition', async () => {
    for (const mediaType of [
      'application/vnd.oasis.opendocument.spreadsheet',
      'application/vnd.ms-excel.sheet.binary.macroenabled.12',
      'application/vnd.ms-excel.sheet.macroenabled.12',
    ]) {
      mockGetMetadata.mockResolvedValue(metadata(mediaType, 100))
      const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))
      await waitFor(() => expect(result.current.status).toBe('ready'))
      expect(result.current).toMatchObject({
        status: 'ready',
        disposition: 'spreadsheet',
        officeUrl: accessUrl,
      })
    }
  })

  it('hands an oversized Office file to external without reading a body', async () => {
    mockGetMetadata.mockResolvedValue(
      metadata(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        MAX_OFFICE_PREVIEW_SIZE + 1,
      ),
    )
    const onExternal = vi.fn()
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose, onExternal))

    await waitFor(() => expect(onExternal).toHaveBeenCalledWith(accessUrl))
    expect(onClose).toHaveBeenCalled()
    expect(result.current.status).toBe('loading')
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('returns the Workfile relay URL for HTML without a body request', async () => {
    mockGetMetadata.mockResolvedValue(metadata('text/html; charset=utf-8', 512))
    const { result } = renderHook(() =>
      useTextAttachment('mention://workfile/12/345.html', onClose),
    )

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'html',
      htmlUrl: accessUrl,
      fileSize: 512,
    })
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('hands a known oversized text file to external without issuing a GET', async () => {
    mockGetMetadata.mockResolvedValue(metadata('text/plain', MAX_TEXT_PREVIEW_SIZE + 1))
    const onExternal = vi.fn()
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose, onExternal))

    await waitFor(() => expect(onExternal).toHaveBeenCalledWith(accessUrl))
    expect(onClose).toHaveBeenCalled()
    expect(result.current.status).toBe('loading')
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('cancels an oversized streamed body and hands it to external', async () => {
    mockGetMetadata.mockResolvedValue(metadata('text/plain', 1))
    const cancel = vi.fn().mockResolvedValue(undefined)
    mockReadAccess.mockResolvedValue({
      headers: new Headers({ 'content-type': 'text/plain' }),
      body: {
        cancel,
        getReader: () => ({
          read: vi.fn().mockResolvedValueOnce({
            done: false,
            value: new Uint8Array(MAX_TEXT_PREVIEW_SIZE + 1),
          }),
          cancel,
        }),
      },
    })
    const onExternal = vi.fn()
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose, onExternal))

    await waitFor(() => expect(onExternal).toHaveBeenCalledWith(accessUrl))
    expect(onClose).toHaveBeenCalled()
    expect(result.current.status).toBe('loading')
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('surfaces the server message instead of a generic HttpError', async () => {
    mockGetMetadata.mockRejectedValue(new SdkError('附件不存在', 404, 'ObjectNotFound'))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({
      status: 'error',
      error: '附件不存在（错误码：ObjectNotFound）',
    })
  })

  it('surfaces the Workfile error code and message', async () => {
    mockGetMetadata.mockRejectedValue(
      new SdkError('工作区文件所在电脑离线', 503, 'ComputerOffline'),
    )
    const { result } = renderHook(() => useTextAttachment(workfileRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({
      status: 'error',
      error: '工作区文件所在电脑离线（错误码：ComputerOffline）',
    })
  })

  it('surfaces a metadata timeout with its error code', async () => {
    mockGetMetadata.mockRejectedValue(new SdkError('请求超时，请稍后重试', 408, 'Timeout'))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({
      status: 'error',
      error: '请求超时，请稍后重试（错误码：Timeout）',
    })
  })

  it('reports an aborted body read as a timeout', async () => {
    mockGetMetadata.mockResolvedValue(metadata('text/plain', 5))
    mockReadAccess.mockRejectedValue(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({ status: 'error', error: '文件读取超时，请稍后重试' })
  })

  it('allows a text attachment exactly at the 2 MiB boundary', async () => {
    mockGetMetadata.mockResolvedValue(metadata('text/plain', MAX_TEXT_PREVIEW_SIZE))
    const chunk = new Uint8Array(MAX_TEXT_PREVIEW_SIZE)
    mockReadAccess.mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(chunk)
            controller.close()
          },
        }),
        {
          headers: {
            'content-length': String(MAX_TEXT_PREVIEW_SIZE),
            'content-type': 'text/plain',
          },
        },
      ),
    )
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.fileSize).toBe(MAX_TEXT_PREVIEW_SIZE)
  })
})
