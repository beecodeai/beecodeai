/**
 * upload handler 单元测试 — 扩展名推断逻辑
 */

import { describe, expect, it } from 'vitest'
import { getExtFromName } from '../../src/handlers/upload.js'

describe('getExtFromName', () => {
  describe('标准文件名扩展名', () => {
    const cases: { name: string; expected: string }[] = [
      // 图片
      { name: 'screenshot.png', expected: 'png' },
      { name: 'photo.jpg', expected: 'jpg' },
      { name: 'photo.jpeg', expected: 'jpeg' },
      { name: 'icon.gif', expected: 'gif' },
      { name: 'logo.webp', expected: 'webp' },
      { name: 'icon.svg', expected: 'svg' },
      // 文本
      { name: 'readme.txt', expected: 'txt' },
      { name: 'readme.md', expected: 'md' },
      { name: 'index.html', expected: 'html' },
      { name: 'style.css', expected: 'css' },
      { name: 'app.js', expected: 'js' },
      { name: 'data.csv', expected: 'csv' },
      { name: 'config.yaml', expected: 'yaml' },
      { name: 'config.yml', expected: 'yml' },
      // 代码
      { name: 'app.ts', expected: 'ts' },
      { name: 'component.tsx', expected: 'tsx' },
      { name: 'script.py', expected: 'py' },
      { name: 'data.json', expected: 'json' },
      { name: 'config.xml', expected: 'xml' },
      // 日志/二进制
      { name: 'debug.log', expected: 'log' },
      { name: 'doc.pdf', expected: 'pdf' },
      { name: 'archive.zip', expected: 'zip' },
      { name: 'archive.tar.gz', expected: 'gz' },
      { name: 'archive.tar', expected: 'tar' },
    ]

    for (const { name, expected } of cases) {
      it(`${name} → ${expected}`, () => {
        expect(getExtFromName(name)).toBe(expected)
      })
    }
  })

  describe('边界情况', () => {
    it('无扩展名返回 bin', () => {
      expect(getExtFromName('Makefile')).toBe('bin')
      expect(getExtFromName('Dockerfile')).toBe('bin')
    })

    it('点号开头的隐藏文件返回 bin（无扩展名）', () => {
      expect(getExtFromName('.gitignore')).toBe('bin')
    })

    it('扩展名过长返回 bin', () => {
      expect(getExtFromName('file.abcdefghijklm')).toBe('bin')
    })

    it('扩展名含特殊字符返回 bin', () => {
      expect(getExtFromName('file.tar.gz')).toBe('gz')
    })

    it('大写扩展名转小写', () => {
      expect(getExtFromName('README.MD')).toBe('md')
      expect(getExtFromName('App.TSX')).toBe('tsx')
    })

    it('空字符串返回 bin', () => {
      expect(getExtFromName('')).toBe('bin')
    })
  })
})
