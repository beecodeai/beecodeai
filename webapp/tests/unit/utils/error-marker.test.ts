/**
 * error-marker.test.ts — 错误标记解析器单元测试 (TDD)
 *
 * 测试意图：验证 parseErrorMarker 函数对
 * 1) 有效错误标记（命中）
 * 2) 普通文本（不命中）
 * 3) 「会话已失效」「会话已关闭」类（需要刷新会话 CTA）
 * 4) 其他错误类（不需要 CTA）
 * 5) 带前置换行的标记（chat-stream.ts 用 `\n\n*[...]*` 格式）
 */

import { describe, expect, it } from 'vitest'
import { parseErrorMarker } from '@/utils/error-marker'

describe('parseErrorMarker', () => {
  describe('非错误标记 — isError=false', () => {
    it('普通文本', () => {
      const result = parseErrorMarker('你好，世界')
      expect(result.isError).toBe(false)
    })

    it('空字符串', () => {
      expect(parseErrorMarker('').isError).toBe(false)
    })

    it('仅包含 *[ 开头但无 ]* 结尾', () => {
      expect(parseErrorMarker('*[不完整标记').isError).toBe(false)
    })

    it('仅包含 ]* 结尾但无 *[ 开头', () => {
      expect(parseErrorMarker('不完整标记]*').isError).toBe(false)
    })

    it('普通 markdown 加粗', () => {
      expect(parseErrorMarker('**粗体**').isError).toBe(false)
    })

    it('正常消息含方括号', () => {
      expect(parseErrorMarker('[link](http://example.com)').isError).toBe(false)
    })
  })

  describe('有效错误标记 — isError=true, message 已剥离包裹符', () => {
    it('简单错误标记', () => {
      const result = parseErrorMarker('*[连接未就绪，请检查 daemon 是否运行]*')
      expect(result.isError).toBe(true)
      expect(result.message).toBe('连接未就绪，请检查 daemon 是否运行')
    })

    it('带前置换行的标记（chat-stream.ts 格式）', () => {
      const result = parseErrorMarker('\n\n*[错误: 流式数据异常]*')
      expect(result.isError).toBe(true)
      expect(result.message).toBe('错误: 流式数据异常')
    })

    it('发送失败类标记', () => {
      const result = parseErrorMarker('*[发送失败: connection refused]*')
      expect(result.isError).toBe(true)
      expect(result.message).toBe('发送失败: connection refused')
    })

    it('Provider 未配置标记', () => {
      const result = parseErrorMarker('*[Provider 配置未加载，请为 Agent 配置模型]*')
      expect(result.isError).toBe(true)
      expect(result.message).toBe('Provider 配置未加载，请为 Agent 配置模型')
    })

    it('中断标记', () => {
      const result = parseErrorMarker('\n\n*[已中断]*')
      expect(result.isError).toBe(true)
      expect(result.message).toBe('已中断')
    })
  })

  describe('offerRefresh — 仅会话失效/关闭类返回 true', () => {
    it('会话已失效 → offerRefresh=true', () => {
      const result = parseErrorMarker('*[会话已失效，请刷新会话: SessionDead]*')
      expect(result.isError).toBe(true)
      expect(result.offerRefresh).toBe(true)
    })

    it('会话已失效（无详情）→ offerRefresh=true', () => {
      const result = parseErrorMarker('*[会话已失效，请刷新会话]*')
      expect(result.isError).toBe(true)
      expect(result.offerRefresh).toBe(true)
    })

    it('会话已关闭 → offerRefresh=true', () => {
      const result = parseErrorMarker('*[会话已关闭，请发送新消息开始新会话]*')
      expect(result.isError).toBe(true)
      expect(result.offerRefresh).toBe(true)
    })

    it('连接未就绪 → offerRefresh=false', () => {
      const result = parseErrorMarker('*[连接未就绪，请检查 daemon 是否运行]*')
      expect(result.isError).toBe(true)
      expect(result.offerRefresh).toBe(false)
    })

    it('发送失败 → offerRefresh=false', () => {
      const result = parseErrorMarker('*[发送失败: 网络超时]*')
      expect(result.isError).toBe(true)
      expect(result.offerRefresh).toBe(false)
    })

    it('普通错误文本（非 session-dead/closed 前缀）→ offerRefresh=false', () => {
      const result = parseErrorMarker('*[错误: 流式数据异常]*')
      expect(result.isError).toBe(true)
      expect(result.offerRefresh).toBe(false)
    })

    it('已中断 → offerRefresh=false', () => {
      const result = parseErrorMarker('\n\n*[已中断]*')
      expect(result.isError).toBe(true)
      expect(result.offerRefresh).toBe(false)
    })

    it('查询活跃会话失败 → offerRefresh=false', () => {
      const result = parseErrorMarker('*[查询活跃会话失败，请检查 daemon 是否运行]*')
      expect(result.isError).toBe(true)
      expect(result.offerRefresh).toBe(false)
    })
  })
})
