/**
 * image-read-guard 单元测试
 *
 * 覆盖场景：
 * 1. Mimo v2.5 Pro 主线程 → 拦截 Read 图片
 * 2. Mimo v2.5 Pro 子 agent → 不拦截（放行）
 * 3. 非视觉模型（Claude Opus 等）→ 不拦截
 * 4. 非 Read 工具 → 不拦截
 * 5. 非图片文件 → 不拦截
 * 6. 空 file_path / 无 tool_input → 不拦截
 * 7. 各种图片扩展名 → 拦截
 * 8. 各种非图片扩展名 → 不拦截
 */

import { describe, expect, it } from 'vitest'

import {
  buildImageReadGuardHooks,
  createImageReadGuardHook,
} from '../../src/services/image-read-guard'

// --------------- helpers ---------------

/** 模拟 SDK PreToolUse Hook input（主线程，agent_id 为 undefined） */
function makeMainThreadInput(overrides: Record<string, unknown> = {}) {
  return {
    session_id: 'test-session-001',
    transcript_path: '/tmp/test-transcript.json',
    cwd: '/home/user/project',
    hook_event_name: 'PreToolUse' as const,
    tool_name: 'Read',
    tool_input: {},
    tool_use_id: 'toolu_001',
    ...overrides,
  }
}

/** 模拟 SDK PreToolUse Hook input（子 agent，agent_id 非空） */
function makeSubAgentInput(overrides: Record<string, unknown> = {}) {
  return makeMainThreadInput({
    agent_id: 'sub-agent-abc',
    agent_type: 'general-purpose',
    ...overrides,
  })
}

/** 调用 hook 并返回是否被 deny */
async function isDenied(
  providerEnv: Record<string, string>,
  input: Record<string, unknown>,
): Promise<boolean> {
  const hook = createImageReadGuardHook(providerEnv)
  const result = await hook(input, undefined, { signal: new AbortController().signal })
  const hso = result?.hookSpecificOutput as Record<string, unknown> | undefined
  return hso?.permissionDecision === 'deny'
}

/** provider env 快捷构造 */
function mimoProEnv(): Record<string, string> {
  return { ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]' }
}

function mimoProCodeBuddyEnv(): Record<string, string> {
  return { CODEBUDDY_MODEL: 'mimo-v2.5-pro[1m]' }
}

function mimoProOpenAIEnv(): Record<string, string> {
  return { OPENAI_MODEL: 'mimo-v2.5-pro[1m]' }
}

function claudeOpusEnv(): Record<string, string> {
  return { ANTHROPIC_MODEL: 'claude-opus-4-8' }
}

// --------------- createImageReadGuardHook ---------------

describe('createImageReadGuardHook', () => {
  // ============================
  // Mimo v2.5 Pro 主线程 → 拦截
  // ============================
  describe('Mimo v2.5 Pro main thread — should block', () => {
    const imageFiles = [
      'screenshot.png',
      'photo.jpg',
      'image.jpeg',
      'anim.gif',
      'bitmap.bmp',
      'img.webp',
      'icon.svg',
      'favicon.ico',
      'scan.tiff',
      'scan.tif',
      'photo.HEIC',
      'photo.heif',
      'img.avif',
    ]

    for (const f of imageFiles) {
      it(`blocks ${f}`, async () => {
        const input = makeMainThreadInput({ tool_input: { file_path: `/tmp/${f}` } })
        const denied = await isDenied(mimoProEnv(), input)
        expect(denied).toBe(true)
      })
    }

    it('uses English systemMessage', async () => {
      const hook = createImageReadGuardHook(mimoProEnv())
      const input = makeMainThreadInput({ tool_input: { file_path: '/tmp/screenshot.png' } })
      const result = await hook(input, undefined, { signal: new AbortController().signal })
      expect(result.systemMessage).toContain('Mimo v2.5 Pro')
      expect(result.systemMessage).toContain('visual understanding')
      expect(result.systemMessage).toContain('cannot read images')
    })

    it('sets permissionDecision to deny', async () => {
      const hook = createImageReadGuardHook(mimoProEnv())
      const input = makeMainThreadInput({ tool_input: { file_path: '/tmp/photo.jpg' } })
      const result = await hook(input, undefined, { signal: new AbortController().signal })
      const hso = result.hookSpecificOutput as Record<string, unknown>
      expect(hso?.hookEventName).toBe('PreToolUse')
      expect(hso?.permissionDecision).toBe('deny')
      expect(hso?.permissionDecisionReason).toContain('Blocked Read')
    })
  })

  // ============================
  // Mimo v2.5 Pro 子 agent → 不拦截
  // ============================
  describe('Mimo v2.5 Pro sub-agent — should allow', () => {
    it('allows sub-agent Read of images (agent_id present)', async () => {
      const input = makeSubAgentInput({ tool_input: { file_path: '/tmp/screenshot.png' } })
      const denied = await isDenied(mimoProEnv(), input)
      expect(denied).toBe(false)
    })
  })

  // ============================
  // 非视觉模型 → 不拦截
  // ============================
  describe('Vision-capable models — should allow', () => {
    const visionModels = [
      { label: 'Claude Opus 4.8', env: { ANTHROPIC_MODEL: 'claude-opus-4-8' } },
      { label: 'Claude Sonnet 4.6', env: { ANTHROPIC_MODEL: 'claude-sonnet-4-6' } },
      { label: 'Claude Haiku 4.5', env: { ANTHROPIC_MODEL: 'claude-haiku-4-5' } },
      { label: 'Mimo v2.5 (haiku)', env: { ANTHROPIC_MODEL: 'mimo-v2.5[1m]' } },
      { label: 'empty ANTHROPIC_MODEL', env: { ANTHROPIC_MODEL: '' } },
      { label: 'no ANTHROPIC_MODEL', env: {} },
    ]

    for (const { label, env } of visionModels) {
      it(`allows ${label}`, async () => {
        const input = makeMainThreadInput({ tool_input: { file_path: '/tmp/screenshot.png' } })
        const denied = await isDenied(env, input)
        expect(denied).toBe(false)
      })
    }
  })

  // ============================
  // 非 Read 工具 → 不拦截
  // ============================
  describe('Non-Read tools — should allow', () => {
    const otherTools = ['Bash', 'Write', 'Edit', 'Glob', 'Grep']

    for (const tool of otherTools) {
      it(`allows ${tool} tool`, async () => {
        const input = makeMainThreadInput({
          tool_name: tool,
          tool_input: { file_path: '/tmp/screenshot.png' },
        })
        const denied = await isDenied(mimoProEnv(), input)
        expect(denied).toBe(false)
      })
    }
  })

  // ============================
  // 非图片文件 → 不拦截
  // ============================
  describe('Non-image files — should allow', () => {
    const nonImageFiles = [
      'main.py',
      'index.js',
      'app.ts',
      'settings.json',
      'README.md',
      'deploy.yaml',
      'styles.css',
      'page.html',
      'main.go',
      'main.rs',
      'report.pdf',
      'script.sh',
      'Cargo.toml',
      'Dockerfile',
      'Makefile',
      '.bashrc',
      '.gitignore',
      'binary', // 无扩展名
    ]

    for (const f of nonImageFiles) {
      it(`allows ${f}`, async () => {
        const input = makeMainThreadInput({ tool_input: { file_path: `/tmp/${f}` } })
        const denied = await isDenied(mimoProEnv(), input)
        expect(denied).toBe(false)
      })
    }
  })

  // ============================
  // 边界情况
  // ============================
  describe('Edge cases', () => {
    it('allows empty file_path', async () => {
      const input = makeMainThreadInput({ tool_input: { file_path: '' } })
      const denied = await isDenied(mimoProEnv(), input)
      expect(denied).toBe(false)
    })

    it('allows undefined tool_input', async () => {
      const input = makeMainThreadInput({ tool_input: undefined })
      const denied = await isDenied(mimoProEnv(), input)
      expect(denied).toBe(false)
    })

    it('allows when tool_input is not an object', async () => {
      const input = makeMainThreadInput({ tool_input: 'read this' })
      const denied = await isDenied(mimoProEnv(), input)
      expect(denied).toBe(false)
    })

    it('allows when tool_input.file_path is not a string', async () => {
      const input = makeMainThreadInput({ tool_input: { file_path: 123 } })
      const denied = await isDenied(mimoProEnv(), input)
      expect(denied).toBe(false)
    })
  })
})

// --------------- buildImageReadGuardHooks ---------------

describe('buildImageReadGuardHooks', () => {
  it('returns empty array for vision-capable models', () => {
    const hooks = buildImageReadGuardHooks(claudeOpusEnv())
    expect(hooks).toEqual([])
  })

  it('returns empty array for empty env', () => {
    const hooks = buildImageReadGuardHooks({})
    expect(hooks).toEqual([])
  })

  it('returns Read-matcher array for Mimo v2.5 Pro', () => {
    const hooks = buildImageReadGuardHooks(mimoProEnv())
    expect(hooks).toHaveLength(1)
    expect(hooks[0].matcher).toBe('Read')
    expect(hooks[0].hooks).toHaveLength(1)
    expect(typeof hooks[0].hooks[0]).toBe('function')
  })

  it('returns empty array for Mimo v2.5 (haiku) which supports vision', () => {
    const hooks = buildImageReadGuardHooks({ ANTHROPIC_MODEL: 'mimo-v2.5[1m]' })
    expect(hooks).toEqual([])
  })
})

// --------------- CodeBuddy provider env — image-read-guard ---------------

describe('CodeBuddy provider env detection', () => {
  describe('buildImageReadGuardHooks', () => {
    it('returns Read-matcher for CODEBUDDY_MODEL=mimo-v2.5-pro (built-in)', () => {
      const hooks = buildImageReadGuardHooks({
        CODEBUDDY_MODEL: 'mimo-v2.5-pro[1m]',
      })
      expect(hooks).toHaveLength(1)
      expect(hooks[0].matcher).toBe('Read')
      expect(hooks[0].hooks).toHaveLength(1)
    })

    it('returns Read-matcher for OPENAI_MODEL=mimo-v2.5-pro (self-hosted)', () => {
      const hooks = buildImageReadGuardHooks({
        OPENAI_MODEL: 'mimo-v2.5-pro[1m]',
      })
      expect(hooks).toHaveLength(1)
      expect(hooks[0].matcher).toBe('Read')
      expect(hooks[0].hooks).toHaveLength(1)
    })

    it('CODEBUDDY_MODEL takes priority over OPENAI_MODEL when both set', () => {
      // Both set; CODEBUDDY_MODEL checked first, both match → returns hooks
      const hooks = buildImageReadGuardHooks({
        CODEBUDDY_MODEL: 'mimo-v2.5-pro[1m]',
        OPENAI_MODEL: 'gpt-5.5',
      })
      expect(hooks).toHaveLength(1)
    })

    it('returns empty for CODEBUDDY_MODEL=vision-capable model', () => {
      const hooks = buildImageReadGuardHooks({
        CODEBUDDY_MODEL: 'claude-opus-4-8',
      })
      expect(hooks).toEqual([])
    })

    it('returns empty for OPENAI_MODEL=vision-capable model', () => {
      const hooks = buildImageReadGuardHooks({
        OPENAI_MODEL: 'gpt-5.5',
      })
      expect(hooks).toEqual([])
    })
  })

  describe('createImageReadGuardHook — CodeBuddy env vars block Read', () => {
    it('blocks Read on image with CODEBUDDY_MODEL=mimo-v2.5-pro', async () => {
      const input = makeMainThreadInput({ tool_input: { file_path: '/tmp/screenshot.png' } })
      const denied = await isDenied(mimoProCodeBuddyEnv(), input)
      expect(denied).toBe(true)
    })

    it('blocks Read on image with OPENAI_MODEL=mimo-v2.5-pro', async () => {
      const input = makeMainThreadInput({ tool_input: { file_path: '/tmp/screenshot.png' } })
      const denied = await isDenied(mimoProOpenAIEnv(), input)
      expect(denied).toBe(true)
    })

    it('does not block with CODEBUDDY_MODEL=vision-capable', async () => {
      const input = makeMainThreadInput({ tool_input: { file_path: '/tmp/screenshot.png' } })
      const denied = await isDenied({ CODEBUDDY_MODEL: 'gpt-5.5' }, input)
      expect(denied).toBe(false)
    })
  })
})
