import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE } from '../../../src/runtime/deepseekharness/app-plugin'
import { DEEPSEEK_HARNESS_RPC_ERROR } from '../../../src/runtime/deepseekharness/rpc'

/**
 * The app plugin runs inside the DSH process and cannot import daemon modules, so
 * its JSON-RPC error codes are embedded as literals. This guard keeps the two
 * definitions in sync; a mismatch would silently break resume classification.
 */
describe('DSH app plugin source', () => {
  it('keeps the stable RPC codes in sync with the daemon', () => {
    for (const code of Object.values(DEEPSEEK_HARNESS_RPC_ERROR)) {
      expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain(String(code))
    }
  })

  it('owns the single stdio surface and the expected methods', () => {
    for (const method of [
      'initialize',
      'session/create',
      'session/resume',
      'session/prompt',
      'session/cancel',
      'shutdown',
    ]) {
      expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain(method)
    }
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('input.consumed')
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('capability self-check failed')
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).not.toContain('require(')
  })

  it('forwards only subagent activity transitions and interrupts children on cancel', () => {
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain("ctx.on('subagent/start'")
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain("ctx.on('subagent/end'")
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain("notify('subagent.activity'")
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain("ctx.get('subagents')")
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain(
      "subagents.interrupt(childId, { kind: 'user', parentSessionId: sessionId })",
    )
    // 只转发活跃性，不把子代理事件或内容转给 daemon。
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).not.toContain('childParents.get(sessionId)')
  })

  it('kills active background jobs on cancel', () => {
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain("ctx.get('jobs')")
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('jobs.list(sessionId)')
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain("jobs.kill(job.id, sessionId, 'user')")
  })

  it('syncs the session model selection before bridging the DSH default model', () => {
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('agentDefaultModel')
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('desiredModelSelection')
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('installModelRoute')
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('modelApi.select(desired)')
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).not.toContain('installDefaultModelRoute')
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('system-prompt/assemble')
  })

  // 插件源码是嵌在模板字符串里的，宿主 tsc 不会检查它的语法：写坏只会等到运行时才炸。
  it('materializes a syntactically valid ES module', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-check-'))
    const file = join(dir, 'beecodeai-dsh.mjs')
    try {
      writeFileSync(file, DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE, 'utf8')
      const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
      expect(result.stderr).toBe('')
      expect(result.status).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
