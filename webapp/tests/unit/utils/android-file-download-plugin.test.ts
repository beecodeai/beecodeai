import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const source = readFileSync(
  resolve(process.cwd(), 'android/app/src/main/java/com/beecodeai/app/FileDownloadPlugin.java'),
  'utf8',
)
const saver = readFileSync(
  resolve(process.cwd(), 'android/app/src/main/java/com/beecodeai/app/DownloadsSaver.java'),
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

  it('saveLocalFile 走共享 DownloadsSaver（与诊断 zip 同一份落盘实现）', () => {
    expect(source).toContain('public void saveLocalFile(PluginCall call)')
    expect(source).toContain('DownloadsSaver.saveBytes(getContext(), filename, mimeType, data)')
    expect(source).toContain('result.put("filename", saved.filename)')
  })

  it('API 29+ 写 MediaStore 公共下载目录', () => {
    expect(saver).toContain('Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q')
    expect(saver).toContain(
      'MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)',
    )
    expect(saver).toContain('values.put(MediaStore.Downloads.DISPLAY_NAME, savedName)')
    expect(saver).toContain('values.put(MediaStore.Downloads.MIME_TYPE, mimeType)')
    expect(saver).toContain(
      'values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)',
    )
    expect(saver).toContain('values.put(MediaStore.Downloads.IS_PENDING, 1)')
    expect(saver).toContain('done.put(MediaStore.Downloads.IS_PENDING, 0)')
  })

  it('API < 29 回退到 App 专属 Documents，文件名只取 basename', () => {
    expect(saver).toContain('getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS)')
    expect(saver).toContain('new File(filename).getName()')
    expect(saver).toContain('return new Saved(Uri.fromFile(target).toString(), target.getName())')
  })
})
