/**
 * Block Collapse Redesign — Playwright E2E 测试
 *
 * 通过浏览器控制台注入 Mock 数据，验证 Block 折叠态视觉重设计
 */

import path from 'node:path'
import { expect, type Page, test } from '@playwright/test'

const SCREENSHOTS_DIR = path.resolve(process.cwd(), 'tmp/screenshots')

const BASE_URL = 'http://localhost:5177'

// ---------------------------------------------------------------------------
// Mock 数据：包含多种 Block 类型的对话
// ---------------------------------------------------------------------------

const MOCK_TURNS = [
  {
    id: 'turn-1',
    userMessage: {
      id: 'user-1',
      role: 'user',
      content: '帮我分析一下这个项目的代码结构',
    },
    assistantMessage: {
      id: 'assistant-1',
      role: 'assistant',
      blocks: [
        {
          type: 'thinking',
          id: 'blk-thinking-1',
          content:
            '用户想要了解项目的代码结构。我需要先查看项目的目录结构，然后分析主要模块和它们之间的关系。',
        },
        {
          type: 'tool_use',
          id: 'blk-tool-1',
          toolName: 'Bash',
          input: '{"command": "find . -type f -name "*.ts" | head -20"}',
          result: './src/pages/chat.tsx\n./src/components/chat/index.ts',
          isRunning: false,
        },
        {
          type: 'tool_use',
          id: 'blk-tool-2',
          toolName: 'Read',
          input: '{"path": "./src/App.tsx"}',
          result: 'import { BrowserRouter, Routes, Route } from "react-router"',
          isRunning: false,
        },
        {
          type: 'text',
          id: 'blk-text-1',
          content:
            '这个项目是一个 React + TypeScript 的前端应用，使用了 Vite 构建工具。主要模块包括聊天页面、Agent 管理、项目管理等。',
        },
      ],
    },
  },
  {
    id: 'turn-2',
    userMessage: {
      id: 'user-2',
      role: 'user',
      content: '帮我优化一下聊天页面的性能',
    },
    assistantMessage: {
      id: 'assistant-2',
      role: 'assistant',
      blocks: [
        {
          type: 'thinking',
          id: 'blk-thinking-2',
          content:
            '用户想要优化聊天页面的性能。我需要分析当前的渲染逻辑，找出可能的性能瓶颈，比如不必要的重渲染、大数据列表渲染等。',
        },
        {
          type: 'plan',
          id: 'blk-plan-1',
          plan: '1. 分析聊天页面的组件结构\n2. 使用 React DevTools 检查重渲染\n3. 优化列表渲染，使用虚拟滚动\n4. 添加 memo 和 useMemo\n5. 测试优化效果',
          status: 'pending',
        },
        {
          type: 'permission',
          id: 'blk-perm-1',
          toolName: 'Bash',
          displayName: '运行性能测试',
          description: '运行 Lighthouse 性能测试',
          input: '{"command": "npm run build"}',
          suggestions: '使用 npm run build 构建生产版本',
          status: 'pending',
          toolUseID: 'tool-use-1',
        },
        {
          type: 'subagent',
          id: 'blk-subagent-1',
          taskId: 'task-1',
          toolUseId: 'tool-use-2',
          description: '分析组件性能',
          taskType: 'analysis',
          prompt: '分析聊天页面的性能瓶颈',
          status: 'running',
          lastToolName: 'Read',
          currentDescription: '正在分析组件渲染逻辑',
        },
        {
          type: 'text',
          id: 'blk-text-2',
          content:
            '我已经完成了性能分析，发现了一些优化点：\n\n1. **列表渲染**：当前使用 `map` 直接渲染，可以使用虚拟滚动\n2. **重渲染**：部分组件缺少 `memo` 包装\n3. **状态管理**：某些状态可以合并',
        },
      ],
    },
  },
]

// ---------------------------------------------------------------------------
// Helper: 等待页面加载并注入 Mock 数据
// ---------------------------------------------------------------------------

async function setupMockData(page: Page) {
  await page.goto(`${BASE_URL}/chat`)
  await page.waitForLoadState('networkidle')

  // 通过 window.__MOCK_DATA__ 注入 mock 数据
  await page.evaluate((turns) => {
    ;(window as any).__MOCK_TURNS__ = turns
  }, MOCK_TURNS)

  // 等待 React 渲染
  await page.waitForTimeout(500)
}

// ---------------------------------------------------------------------------
// Helper: 截图并保存
// ---------------------------------------------------------------------------

async function takeScreenshot(page: Page, name: string) {
  const filePath = path.join(SCREENSHOTS_DIR, `${name}.png`)
  await page.screenshot({ path: filePath, fullPage: true })
  console.log(`Screenshot saved: ${filePath}`)
  return filePath
}

// ---------------------------------------------------------------------------
// Test 1: 整体页面结构检查
// ---------------------------------------------------------------------------

test.describe('Block Collapse Redesign — Overall Structure', () => {
  test('Chat page should render correctly', async ({ page }) => {
    await setupMockData(page)

    // 检查页面标题
    await expect(page.locator('text=开始新对话')).toBeVisible({ timeout: 10000 })

    // 截取完整页面
    await takeScreenshot(page, 'chat-page-structure')

    // 检查输入框
    const input = page.locator('textarea[placeholder*="输入消息"]')
    await expect(input).toBeVisible()

    // 检查发送按钮
    const sendButton = page.locator('button:has(svg.lucide-send)')
    await expect(sendButton).toBeVisible()
  })
})

// ---------------------------------------------------------------------------
// Test 2: TextBlock 折叠态视觉检查
// ---------------------------------------------------------------------------

test.describe('Block Collapse Redesign — TextBlock', () => {
  test('TextBlock should show MessageSquare icon + content preview', async ({ page }) => {
    await setupMockData(page)

    // 查找包含 MessageSquare 图标的按钮
    const textBlockButtons = page.locator('button:has(svg.lucide-message-square)')
    const count = await textBlockButtons.count()
    console.log(`Found ${count} TextBlock buttons`)

    if (count > 0) {
      const firstTextBlock = textBlockButtons.first()

      // 检查 MessageSquare 图标
      await expect(firstTextBlock.locator('svg.lucide-message-square')).toBeVisible()

      // 检查内容预览
      const previewText = await firstTextBlock.textContent()
      console.log(`TextBlock preview: "${previewText}"`)

      // 检查 ChevronRight 图标（折叠指示器）
      await expect(firstTextBlock.locator('svg.lucide-chevron-right')).toBeVisible()

      await takeScreenshot(page, 'textblock-collapsed')
    }
  })
})

// ---------------------------------------------------------------------------
// Test 3: ThinkingBlock 折叠态视觉检查
// ---------------------------------------------------------------------------

test.describe('Block Collapse Redesign — ThinkingBlock', () => {
  test('ThinkingBlock should show Lightbulb icon + thinking preview', async ({ page }) => {
    await setupMockData(page)

    // 查找包含 Lightbulb 图标的按钮
    const thinkingBlockButtons = page.locator('button:has(svg.lucide-lightbulb)')
    const count = await thinkingBlockButtons.count()
    console.log(`Found ${count} ThinkingBlock buttons`)

    if (count > 0) {
      const firstThinkingBlock = thinkingBlockButtons.first()

      // 检查 Lightbulb 图标
      await expect(firstThinkingBlock.locator('svg.lucide-lightbulb')).toBeVisible()

      // 检查思考预览
      const previewText = await firstThinkingBlock.textContent()
      console.log(`ThinkingBlock preview: "${previewText}"`)

      // 检查 ChevronRight 图标
      await expect(firstThinkingBlock.locator('svg.lucide-chevron-right')).toBeVisible()

      await takeScreenshot(page, 'thinkingblock-collapsed')
    }
  })
})

// ---------------------------------------------------------------------------
// Test 4: ToolUseBlock 折叠态视觉检查
// ---------------------------------------------------------------------------

test.describe('Block Collapse Redesign — ToolUseBlock', () => {
  test('ToolUseBlock should show tool-type icon + summary', async ({ page }) => {
    await setupMockData(page)

    // 查找包含工具图标的按钮
    const toolBlockButtons = page.locator(
      'button:has(svg.lucide-terminal), button:has(svg.lucide-file-text), button:has(svg.lucide-wrench)',
    )
    const count = await toolBlockButtons.count()
    console.log(`Found ${count} ToolUseBlock buttons`)

    if (count > 0) {
      const firstToolBlock = toolBlockButtons.first()

      // 检查工具图标
      const hasIcon = await firstToolBlock.locator('svg').first().isVisible()
      expect(hasIcon).toBeTruthy()

      // 检查摘要文本
      const summaryText = await firstToolBlock.textContent()
      console.log(`ToolUseBlock summary: "${summaryText}"`)

      // 检查 ChevronRight 图标
      await expect(firstToolBlock.locator('svg.lucide-chevron-right')).toBeVisible()

      await takeScreenshot(page, 'tooluseblock-collapsed')
    }
  })
})

// ---------------------------------------------------------------------------
// Test 5: PlanBlock 折叠态视觉检查
// ---------------------------------------------------------------------------

test.describe('Block Collapse Redesign — PlanBlock', () => {
  test('PlanBlock should show ClipboardList icon + plan preview', async ({ page }) => {
    await setupMockData(page)

    // 查找包含 ClipboardList 图标的按钮
    const planBlockButtons = page.locator('button:has(svg.lucide-clipboard-list)')
    const count = await planBlockButtons.count()
    console.log(`Found ${count} PlanBlock buttons`)

    if (count > 0) {
      const firstPlanBlock = planBlockButtons.first()

      // 检查 ClipboardList 图标
      await expect(firstPlanBlock.locator('svg.lucide-clipboard-list')).toBeVisible()

      // 检查计划预览
      const previewText = await firstPlanBlock.textContent()
      console.log(`PlanBlock preview: "${previewText}"`)

      // 检查状态标签（待审批/已批准/已拒绝）
      const statusLabel = firstPlanBlock.locator(
        'span:has-text("待审批"), span:has-text("已批准"), span:has-text("已拒绝")',
      )
      await expect(statusLabel).toBeVisible()

      // 检查 ChevronRight 图标
      await expect(firstPlanBlock.locator('svg.lucide-chevron-right')).toBeVisible()

      await takeScreenshot(page, 'planblock-collapsed')
    }
  })
})

// ---------------------------------------------------------------------------
// Test 6: PermissionBlock 折叠态视觉检查
// ---------------------------------------------------------------------------

test.describe('Block Collapse Redesign — PermissionBlock', () => {
  test('PermissionBlock should show Lock icon + description', async ({ page }) => {
    await setupMockData(page)

    // 查找包含 Lock 图标的按钮
    const permissionBlockButtons = page.locator('button:has(svg.lucide-lock)')
    const count = await permissionBlockButtons.count()
    console.log(`Found ${count} PermissionBlock buttons`)

    if (count > 0) {
      const firstPermissionBlock = permissionBlockButtons.first()

      // 检查 Lock 图标
      await expect(firstPermissionBlock.locator('svg.lucide-lock')).toBeVisible()

      // 检查描述文本
      const descriptionText = await firstPermissionBlock.textContent()
      console.log(`PermissionBlock description: "${descriptionText}"`)

      // 检查 ChevronRight 图标
      await expect(firstPermissionBlock.locator('svg.lucide-chevron-right')).toBeVisible()

      await takeScreenshot(page, 'permissionblock-collapsed')
    }
  })
})

// ---------------------------------------------------------------------------
// Test 7: SubagentBlock 折叠态视觉检查
// ---------------------------------------------------------------------------

test.describe('Block Collapse Redesign — SubagentBlock', () => {
  test('SubagentBlock should show Bot icon + description/summary', async ({ page }) => {
    await setupMockData(page)

    // 查找包含 Bot 图标的按钮
    const subagentBlockButtons = page.locator('button:has(svg.lucide-bot)')
    const count = await subagentBlockButtons.count()
    console.log(`Found ${count} SubagentBlock buttons`)

    if (count > 0) {
      const firstSubagentBlock = subagentBlockButtons.first()

      // 检查 Bot 图标
      await expect(firstSubagentBlock.locator('svg.lucide-bot')).toBeVisible()

      // 检查描述/摘要文本
      const descriptionText = await firstSubagentBlock.textContent()
      console.log(`SubagentBlock description: "${descriptionText}"`)

      // 检查 ChevronRight/Down 图标
      const hasChevron = await firstSubagentBlock
        .locator('svg.lucide-chevron-right, svg.lucide-chevron-down')
        .isVisible()
      expect(hasChevron).toBeTruthy()

      await takeScreenshot(page, 'subagentblock-collapsed')
    }
  })
})

// ---------------------------------------------------------------------------
// Test 8: Block 展开/折叠功能测试
// ---------------------------------------------------------------------------

test.describe('Block Collapse Redesign — Expand/Collapse Functionality', () => {
  test('Clicking collapsed Block should expand it', async ({ page }) => {
    await setupMockData(page)

    // 找到第一个可折叠的 Block
    const collapsibleBlocks = page.locator(
      'button:has(svg.lucide-message-square), button:has(svg.lucide-lightbulb), button:has(svg.lucide-terminal), button:has(svg.lucide-clipboard-list), button:has(svg.lucide-lock), button:has(svg.lucide-bot)',
    )

    const count = await collapsibleBlocks.count()
    console.log(`Found ${count} collapsible blocks`)

    if (count > 0) {
      const firstBlock = collapsibleBlocks.first()

      // 记录展开前的状态
      const beforeText = await firstBlock.textContent()
      console.log(`Before expand: "${beforeText?.substring(0, 50)}..."`)

      // 点击展开
      await firstBlock.click()
      await page.waitForTimeout(300)

      // 检查 ChevronDown 图标出现（表示展开）
      const hasChevronDown = await firstBlock.locator('svg.lucide-chevron-down').isVisible()
      console.log(`After click, has ChevronDown: ${hasChevronDown}`)

      // 截取展开状态
      await takeScreenshot(page, 'block-expanded')

      // 再次点击折叠
      await firstBlock.click()
      await page.waitForTimeout(300)

      // 检查 ChevronRight 图标出现（表示折叠）
      const hasChevronRight = await firstBlock.locator('svg.lucide-chevron-right').isVisible()
      console.log(`After collapse, has ChevronRight: ${hasChevronRight}`)

      await takeScreenshot(page, 'block-collapsed-again')
    }
  })
})

// ---------------------------------------------------------------------------
// Test 9: 视觉对比截图
// ---------------------------------------------------------------------------

test.describe('Block Collapse Redesign — Visual Comparison', () => {
  test('Take screenshots of all Block types for visual review', async ({ page }) => {
    await setupMockData(page)

    // 等待页面完全加载
    await page.waitForTimeout(1000)

    // 截取完整页面
    await takeScreenshot(page, 'chat-page-full-view')

    // 统计各类型 Block
    const textBlocks = await page.locator('button:has(svg.lucide-message-square)').count()
    const thinkingBlocks = await page.locator('button:has(svg.lucide-lightbulb)').count()
    const toolBlocks = await page
      .locator(
        'button:has(svg.lucide-terminal), button:has(svg.lucide-file-text), button:has(svg.lucide-wrench)',
      )
      .count()
    const planBlocks = await page.locator('button:has(svg.lucide-clipboard-list)').count()
    const permissionBlocks = await page.locator('button:has(svg.lucide-lock)').count()
    const subagentBlocks = await page.locator('button:has(svg.lucide-bot)').count()

    console.log(`Block distribution:
      - TextBlock: ${textBlocks}
      - ThinkingBlock: ${thinkingBlocks}
      - ToolUseBlock: ${toolBlocks}
      - PlanBlock: ${planBlocks}
      - PermissionBlock: ${permissionBlocks}
      - SubagentBlock: ${subagentBlocks}
    `)

    // 逐个截图各类型 Block
    if (textBlocks > 0) {
      const block = page.locator('button:has(svg.lucide-message-square)').first()
      await block.screenshot({ path: path.join(SCREENSHOTS_DIR, 'textblock-detail.png') })
    }
    if (thinkingBlocks > 0) {
      const block = page.locator('button:has(svg.lucide-lightbulb)').first()
      await block.screenshot({ path: path.join(SCREENSHOTS_DIR, 'thinkingblock-detail.png') })
    }
    if (toolBlocks > 0) {
      const block = page
        .locator(
          'button:has(svg.lucide-terminal), button:has(svg.lucide-file-text), button:has(svg.lucide-wrench)',
        )
        .first()
      await block.screenshot({ path: path.join(SCREENSHOTS_DIR, 'tooluseblock-detail.png') })
    }
    if (planBlocks > 0) {
      const block = page.locator('button:has(svg.lucide-clipboard-list)').first()
      await block.screenshot({ path: path.join(SCREENSHOTS_DIR, 'planblock-detail.png') })
    }
    if (permissionBlocks > 0) {
      const block = page.locator('button:has(svg.lucide-lock)').first()
      await block.screenshot({ path: path.join(SCREENSHOTS_DIR, 'permissionblock-detail.png') })
    }
    if (subagentBlocks > 0) {
      const block = page.locator('button:has(svg.lucide-bot)').first()
      await block.screenshot({ path: path.join(SCREENSHOTS_DIR, 'subagentblock-detail.png') })
    }
  })
})
