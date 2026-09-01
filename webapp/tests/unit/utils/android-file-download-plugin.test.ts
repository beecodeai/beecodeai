import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const source = readFileSync(
  resolve(process.cwd(), 'android/app/src/main/java/com/beecodeai/app/FileDownloadPlugin.java'),
  'utf8',
)

describe('Android FileDownload plugin completion behavior', () => {
  it('saves to the public Download directory and reports the location without opening the file', () => {
    expect(source).toContain(
      'request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename)',
    )
    expect(source).toContain('"已保存到 下载/" + filename')
    expect(source).not.toContain('Intent.ACTION_VIEW')
    expect(source).not.toContain('startActivity(')

    const registerDownload = source.indexOf('pendingDownloads.put(downloadId, filename)')
    const verifyFastDownload = source.indexOf(
      'handleDownloadStatus(getContext(), downloadId)',
      registerDownload,
    )
    expect(registerDownload).toBeGreaterThan(0)
    expect(verifyFastDownload).toBeGreaterThan(registerDownload)
  })
})
