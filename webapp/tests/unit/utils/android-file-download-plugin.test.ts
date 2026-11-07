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
    // 保存路径本身不打开文件；打开/分享是独立方法。
    expect(source).toContain('public void openSavedFile(PluginCall call)')
    expect(source).toContain('public void shareSavedFile(PluginCall call)')
    expect(source).toContain('FileProvider.getUriForFile')
    expect(source).toContain('Intent.ACTION_SEND')

    const registerDownload = source.indexOf('pendingDownloads.put(downloadId, filename)')
    const verifyFastDownload = source.indexOf(
      'handleDownloadStatus(getContext(), downloadId)',
      registerDownload,
    )
    expect(registerDownload).toBeGreaterThan(0)
    expect(verifyFastDownload).toBeGreaterThan(registerDownload)
  })
})
describe('Android FileDownload plugin binary/text export', () => {
  it('supports base64 binary payloads with an explicit MIME type', () => {
    expect(source).toContain('android.util.Base64.decode(base64, android.util.Base64.DEFAULT)')
    expect(source).toContain('mimeType = "application/octet-stream"')
    expect(source).toContain('call.getString("mimeType")')
  })

  it('exposes saveLocalFile and writes to MediaStore Downloads on API 29+', () => {
    expect(source).toContain('public void saveLocalFile(PluginCall call)')
    expect(source).toContain('Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q')
    expect(source).toContain(
      'MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)',
    )
    expect(source).toContain('values.put(MediaStore.Downloads.DISPLAY_NAME, savedName)')
    expect(source).toContain('values.put(MediaStore.Downloads.MIME_TYPE, mimeType)')
    expect(source).toContain(
      'values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)',
    )
    expect(source).toContain('values.put(MediaStore.Downloads.IS_PENDING, 1)')
    expect(source).toContain('done.put(MediaStore.Downloads.IS_PENDING, 0)')
    expect(source).toContain('result.put("filename", actualName)')
  })

  it('falls back to app Documents on API < 29 with an explicit path message', () => {
    expect(source).toContain('getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS)')
    // 文件名经过 basename 消毒后再回传（task 44725），断言实际落盘名
    expect(source).toContain('result.put("filename", target.getName())')
    expect(source).toContain('call.reject("base64 or text is required")')
  })
})
