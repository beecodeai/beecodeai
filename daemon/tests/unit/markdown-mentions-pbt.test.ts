/**
 * markdown-mentions PBT — 用 fast-check 验证 mention 提取的属性
 *
 * 被测代码：daemon/src/utils/markdown-mentions.ts 的 extractMentions
 *           daemon/src/utils/markdown-attachments.ts 的 extractAttachmentRelpaths
 *
 * 属性：
 * 1. mention round-trip: 构造 mention link → markdown → 解析 → 还原
 * 2. 不相关文本不影响提取结果
 * 3. 代码块中的 mention:// 不被提取（already tested, PBT 验证随机文本）
 * 4. 重复 mention 正确处理
 * 5. 空输入安全
 */
import fc from 'fast-check'
import { describe, it } from 'vitest'
import { extractAttachmentRelpaths } from '../../src/utils/markdown-attachments'
import { extractMentionedAgentIds, extractMentions } from '../../src/utils/markdown-mentions'

// ─── arbitraries ───────────────────────────────────────────────────────

/** agent/task ID（字母数字 + 下划线 + 连字符） */
const idArb = fc.string({ minLength: 1, maxLength: 10 }).filter((s) => /^[a-z0-9_-]+$/i.test(s))

/** 随机文本片段（不含 mention 协议、代码块标记、HTML 标记字符） */
const plainTextArb = fc
  .string({ minLength: 0, maxLength: 30 })
  .filter(
    (s) =>
      !s.includes('mention://') &&
      !s.includes('attachment://') &&
      !s.includes('`') &&
      !s.includes('<') &&
      !s.includes('>'),
  )

// ─── 测试 ──────────────────────────────────────────────────────────────

describe('markdown mentions — PBT', () => {
  // 属性 1: mention round-trip — 构造 → 解析 → 还原
  it('构造的 mention link 可以被正确解析', () => {
    fc.assert(
      fc.property(idArb, (agentId) => {
        const content = `[@${agentId}](mention://agent/${agentId})`
        const result = extractMentions(content)
        return result.agent_ids.length === 1 && result.agent_ids[0] === agentId
      }),
      { numRuns: 1000 },
    )
  })

  // 属性 2: 不相关文本不影响 mention 提取
  it('不相关文本不影响 mention 提取结果', () => {
    fc.assert(
      fc.property(
        fc.array(plainTextArb, { minLength: 0, maxLength: 10 }),
        idArb,
        (noise, agentId) => {
          const mentionLink = `[@${agentId}](mention://agent/${agentId})`
          // 随机插入 noise 到任意位置
          const before = noise.join('\n')
          const content = `${before}\n${mentionLink}\n${noise.join(' ')}`
          const result = extractMentions(content)
          return result.agent_ids.includes(agentId)
        },
      ),
      { numRuns: 500 },
    )
  })

  // 属性 3: 代码块/行内代码中的 mention:// 不被提取
  it('代码块中的 mention:// 不被提取', () => {
    fc.assert(
      fc.property(idArb, (agentId) => {
        // 代码块中的 mention
        const content = `\`\`\`\n[@${agentId}](mention://agent/${agentId})\n\`\`\``
        const result = extractMentions(content)
        // 代码块中的 mention 不应被提取
        return result.agent_ids.length === 0
      }),
      { numRuns: 500 },
    )
  })

  // 属性 4: 行内代码中的 mention:// 不被提取
  it('行内代码中的 mention:// 不被提取', () => {
    fc.assert(
      fc.property(idArb, (agentId) => {
        const content = `\`[@${agentId}](mention://agent/${agentId})\``
        const result = extractMentions(content)
        return result.agent_ids.length === 0
      }),
      { numRuns: 500 },
    )
  })

  // 属性 5: 空/异常输入安全
  it('空输入和异常输入不抛异常', () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        try {
          extractMentions(text)
          extractMentionedAgentIds(text)
          extractAttachmentRelpaths(text)
          return true
        } catch {
          return false
        }
      }),
      { numRuns: 2000 },
    )
  })

  // 属性 6: boss 始终被 EXCLUDED
  it('@boss 的 mention 被 extractMentionedAgentIds 排除', () => {
    fc.assert(
      fc.property(fc.array(idArb.filter((s) => s !== 'boss')), (agentIds) => {
        // 构造含 @boss + 其他 agent 的 mention
        let content = '[@boss](mention://agent/boss)'
        for (const id of agentIds) {
          content += ` [@${id}](mention://agent/${id})`
        }
        const result = extractMentionedAgentIds(content)
        // boss 不应出现
        return !result.includes('boss')
      }),
      { numRuns: 500 },
    )
  })
})

describe('markdown attachments — PBT', () => {
  // 属性 7: attachment round-trip
  it('构造的 attachment link 可以被正确解析', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 10 }).filter((s) => /^[a-z0-9/_.-]+$/i.test(s)),
        (relpath) => {
          const content = `[file](attachment://${relpath})`
          const result = extractAttachmentRelpaths(content)
          return result.length === 1 && result[0] === relpath
        },
      ),
      { numRuns: 1000 },
    )
  })

  // 属性 8: 图片 attachment 也被识别
  it('图片语法 ![](attachment://...) 被正确识别', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 10 }).filter((s) => /^[a-z0-9/_.-]+$/i.test(s)),
        (relpath) => {
          const content = `![](attachment://${relpath})`
          const result = extractAttachmentRelpaths(content)
          return result.length === 1 && result[0] === relpath
        },
      ),
      { numRuns: 500 },
    )
  })

  // 属性 9: 代码块中的 attachment:// 不被提取
  it('代码块中的 attachment:// 不被提取', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 10 }).filter((s) => /^[a-z0-9/_.-]+$/i.test(s)),
        (relpath) => {
          const content = `\`\`\`\n![img](attachment://${relpath})\n\`\`\``
          const result = extractAttachmentRelpaths(content)
          return result.length === 0
        },
      ),
      { numRuns: 500 },
    )
  })
})
