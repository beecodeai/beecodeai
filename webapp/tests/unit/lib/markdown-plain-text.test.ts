import { describe, expect, it } from 'vitest'
import { extractTaskTitle, markdownToPlainText, splitTaskInput } from '@/lib/markdown-plain-text'

describe('markdownToPlainText', () => {
  it('把 mention 链接换成可见名字，去掉开头 @', () => {
    expect(markdownToPlainText('[@验收 CodeBuddy](mention://agent/75) 修登录页')).toBe(
      '验收 CodeBuddy 修登录页',
    )
  })

  it('普通链接保留文字，不带 url', () => {
    expect(markdownToPlainText('[登录页](https://example.com/a.b) 打不开')).toBe('登录页 打不开')
  })

  it('单换行是边界（remarkBreaks）', () => {
    expect(markdownToPlainText('第一行\n第二行')).toBe('第一行\n第二行')
  })

  it('图片不进纯文本', () => {
    expect(markdownToPlainText('看这个 ![截图](mention://attachment/1.png)')).toBe('看这个')
  })

  it('行内代码取内容', () => {
    expect(markdownToPlainText('改 `nextRunAt` 的判定')).toBe('改 nextRunAt 的判定')
  })
})

describe('extractTaskTitle', () => {
  it('没有边界时整条是标题', () => {
    expect(extractTaskTitle('修登录页键盘遮挡')).toBe('修登录页键盘遮挡')
  })

  it('句号是边界，去掉末尾句号', () => {
    expect(extractTaskTitle('修登录页键盘遮挡。手机上输入密码后键盘挡住保存按钮。')).toBe(
      '修登录页键盘遮挡',
    )
  })

  it('换行是边界', () => {
    expect(extractTaskTitle('修登录页键盘遮挡\n手机上输入密码后键盘挡住保存按钮。')).toBe(
      '修登录页键盘遮挡',
    )
  })

  it('句首 mention 变成名字保留', () => {
    expect(extractTaskTitle('[@验收 CodeBuddy](mention://agent/75) 修登录页键盘遮挡')).toBe(
      '验收 CodeBuddy 修登录页键盘遮挡',
    )
  })

  it('只有 mention 时标题是名字', () => {
    expect(extractTaskTitle('[@验收 CodeBuddy](mention://agent/75)')).toBe('验收 CodeBuddy')
  })

  it('第一段只有 mention 时标题是名字（不跳到下一段）', () => {
    expect(extractTaskTitle('[@某人](mention://agent/1)\n\n第二段才是正文')).toBe('某人')
  })

  it('全空白没有标题', () => {
    expect(extractTaskTitle('   ')).toBe('')
  })
})

describe('splitTaskInput', () => {
  it('描述始终是输入原文（只 trim 首尾）', () => {
    const raw = '  修登录页键盘遮挡。手机上输入密码后键盘挡住保存按钮。  '
    expect(splitTaskInput(raw)).toEqual({
      title: '修登录页键盘遮挡',
      description: '修登录页键盘遮挡。手机上输入密码后键盘挡住保存按钮。',
    })
  })

  it('描述完整保留 mention 语法', () => {
    const raw = '[@验收 CodeBuddy](mention://agent/75) 修登录页键盘遮挡'
    expect(splitTaskInput(raw)).toEqual({
      title: '验收 CodeBuddy 修登录页键盘遮挡',
      description: raw,
    })
  })
})
