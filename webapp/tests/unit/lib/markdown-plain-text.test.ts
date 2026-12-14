import { describe, expect, it } from 'vitest'
import { extractTaskTitle, markdownToPlainText, splitTaskInput } from '@/lib/markdown-plain-text'

describe('markdownToPlainText', () => {
  it('点名（@）整段不进纯文本', () => {
    expect(markdownToPlainText('[@验收 CodeBuddy](mention://agent/75) 修登录页')).toBe('修登录页')
  })

  it('凭证、代码库去掉类型标记、保留名字', () => {
    expect(markdownToPlainText('部署 [🔑 account.env](mention://credential/4) 到测试环境')).toBe(
      '部署 account.env 到测试环境',
    )
    expect(markdownToPlainText('迁移 [📚 库存系统](mention://repo/67) 的数据')).toBe(
      '迁移 库存系统 的数据',
    )
  })

  it('任务引用名字以 @ 开头也保留（不是点名）', () => {
    expect(markdownToPlainText('[@某人 的问题](mention://task/123) 跟进')).toBe('@某人 的问题 跟进')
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

  it('句首点名不进标题', () => {
    expect(extractTaskTitle('[@验收 CodeBuddy](mention://agent/75) 修登录页键盘遮挡')).toBe(
      '修登录页键盘遮挡',
    )
  })

  it('线上案例：句尾点名不进标题', () => {
    expect(
      extractTaskTitle(
        '帮我更新到最新版 gzh cli ，然后打开我的小红书看看 [@K70派](mention://agent/98)',
      ),
    ).toBe('帮我更新到最新版 gzh cli ，然后打开我的小红书看看')
  })

  it('只有点名时没有标题', () => {
    expect(extractTaskTitle('[@验收 CodeBuddy](mention://agent/75)')).toBe('')
  })

  it('第一段只有点名时顺延到下一段', () => {
    expect(extractTaskTitle('[@某人](mention://agent/1)\n\n第二段才是正文')).toBe('第二段才是正文')
  })

  it('手写的人引用（不带 @）保留文字', () => {
    expect(extractTaskTitle('[验收 CodeBuddy](mention://agent/75) 修登录页键盘遮挡')).toBe(
      '验收 CodeBuddy 修登录页键盘遮挡',
    )
  })

  it('只有凭证时标题是凭证名（去掉标记）', () => {
    expect(extractTaskTitle('[🔑 account.env](mention://credential/4)')).toBe('account.env')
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
      title: '修登录页键盘遮挡',
      description: raw,
    })
  })
})
