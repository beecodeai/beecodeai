import { describe, expect, it } from 'vitest'
import { getPreviewType, isTextPreviewable } from '@/utils/file-type'

describe('isTextPreviewable', () => {
  describe('Markdown 文件', () => {
    it('.md 返回 true', () => {
      expect(isTextPreviewable('README.md')).toBe(true)
    })

    it('.markdown 返回 true', () => {
      expect(isTextPreviewable('guide.markdown')).toBe(true)
    })

    it('大写扩展名 .MD 返回 true', () => {
      expect(isTextPreviewable('README.MD')).toBe(true)
    })
  })

  describe('代码文件', () => {
    it('.py 返回 true', () => expect(isTextPreviewable('app.py')).toBe(true))
    it('.js 返回 true', () => expect(isTextPreviewable('main.js')).toBe(true))
    it('.ts 返回 true', () => expect(isTextPreviewable('types.ts')).toBe(true))
    it('.tsx 返回 true', () => expect(isTextPreviewable('Component.tsx')).toBe(true))
    it('.json 返回 true', () => expect(isTextPreviewable('data.json')).toBe(true))
    it('.html 返回 false（应走 WebView 渲染网页）', () =>
      expect(isTextPreviewable('index.html')).toBe(false))
    it('.css 返回 true', () => expect(isTextPreviewable('style.css')).toBe(true))
    it('.yaml 返回 true', () => expect(isTextPreviewable('config.yaml')).toBe(true))
    it('.sql 返回 true', () => expect(isTextPreviewable('schema.sql')).toBe(true))
    it('.sh 返回 true', () => expect(isTextPreviewable('script.sh')).toBe(true))
    it('.rs 返回 true', () => expect(isTextPreviewable('main.rs')).toBe(true))
    it('.go 返回 true', () => expect(isTextPreviewable('server.go')).toBe(true))
    it('.java 返回 true', () => expect(isTextPreviewable('App.java')).toBe(true))
    it('.vue 返回 true', () => expect(isTextPreviewable('App.vue')).toBe(true))
    it('.xml 返回 true', () => expect(isTextPreviewable('config.xml')).toBe(true))
    it('.diff 返回 true', () => expect(isTextPreviewable('changes.diff')).toBe(true))
  })

  describe('纯文本文件', () => {
    it('.txt 返回 true', () => expect(isTextPreviewable('notes.txt')).toBe(true))
    it('.log 返回 true', () => expect(isTextPreviewable('server.log')).toBe(true))
    it('.csv 返回 true', () => expect(isTextPreviewable('data.csv')).toBe(true))
    it('.tsv 返回 true', () => expect(isTextPreviewable('data.tsv')).toBe(true))
  })

  describe('非文本文件', () => {
    it('.pdf 返回 false', () => expect(isTextPreviewable('report.pdf')).toBe(false))
    it('.zip 返回 false', () => expect(isTextPreviewable('archive.zip')).toBe(false))
    it('.apk 返回 false', () => expect(isTextPreviewable('app.apk')).toBe(false))
    it('.png 返回 false', () => expect(isTextPreviewable('screenshot.png')).toBe(false))
    it('.docx 返回 false', () => expect(isTextPreviewable('document.docx')).toBe(false))
  })

  describe('边界情况', () => {
    it('无扩展名的普通文件返回 false', () => {
      expect(isTextPreviewable('unknownfile')).toBe(false)
    })

    it('无扩展名的 Makefile 命中 CODE_EXTS 返回 true', () => {
      expect(isTextPreviewable('Makefile')).toBe(true)
    })

    it('无扩展名的 Dockerfile 命中 CODE_EXTS 返回 true', () => {
      expect(isTextPreviewable('Dockerfile')).toBe(true)
    })

    it('空字符串返回 false', () => {
      expect(isTextPreviewable('')).toBe(false)
    })

    it('多扩展名取最后一个（.tar.gz → gz 不在集合 → false）', () => {
      expect(isTextPreviewable('archive.tar.gz')).toBe(false)
    })

    it('.env 返回 true', () => {
      expect(isTextPreviewable('.env')).toBe(true)
    })

    it('混合大小写', () => {
      expect(isTextPreviewable('README.Md')).toBe(true)
    })

    it('仅有点号无扩展名返回 false', () => {
      expect(isTextPreviewable('file.')).toBe(false)
    })
  })
})

describe('getPreviewType', () => {
  it('.md 返回 md', () => {
    expect(getPreviewType('README.md')).toBe('md')
  })

  it('.markdown 返回 md', () => {
    expect(getPreviewType('notes.markdown')).toBe('md')
  })

  it('.py 返回 code', () => {
    expect(getPreviewType('app.py')).toBe('code')
  })

  it('.ts 返回 code', () => {
    expect(getPreviewType('types.ts')).toBe('code')
  })

  it('.json 返回 code', () => {
    expect(getPreviewType('data.json')).toBe('code')
  })

  it('.html 返回 text（应走 WebView 渲染网页）', () => {
    expect(getPreviewType('index.html')).toBe('text')
  })

  it('.txt 返回 text', () => {
    expect(getPreviewType('readme.txt')).toBe('text')
  })

  it('.log 返回 text', () => {
    expect(getPreviewType('output.log')).toBe('text')
  })

  it('.csv 和 .tsv 返回 text', () => {
    expect(getPreviewType('data.csv')).toBe('text')
    expect(getPreviewType('data.tsv')).toBe('text')
  })

  it('未知扩展名返回 text', () => {
    expect(getPreviewType('file.xyz')).toBe('text')
  })
})
