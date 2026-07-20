import { describe, expect, it } from 'vitest'
import { extractFilename } from '@/plugins/file-download'

describe('extractFilename', () => {
  it('从 ?name= 提取展示名（优先）', () => {
    expect(extractFilename('http://daemon/uploads/uuid.docx?name=test.zip')).toBe('test.zip')
  })

  it('?name= 不存在时回退 pathname basename', () => {
    expect(extractFilename('http://daemon/uploads/uuid.docx')).toBe('uuid.docx')
  })

  it('无效 URL 返回 "download"', () => {
    expect(extractFilename('not-a-url')).toBe('download')
  })

  it('空字符串返回 "download"', () => {
    expect(extractFilename('')).toBe('download')
  })

  it('?name= 包含特殊字符时正常提取', () => {
    expect(extractFilename('http://daemon/uploads/uuid.docx?name=hello world.pdf')).toBe(
      'hello world.pdf',
    )
  })
})
