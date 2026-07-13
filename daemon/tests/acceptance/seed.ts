/**
 * Acceptance Test Seed — 初始化验收测试数据库
 *
 * 用法：
 *   npx tsx tests/acceptance/seed.ts [db-path]
 *
 * 流程：
 *   1. 创建空 SQLite 数据库
 *   2. daemon 启动时会自动运行 drizzle migration 创建完整 schema
 *   3. 本脚本只插入 seed 数据（providers、agents、repo、stages）
 *
 * 环境变量（从 .env.acceptance 读取）：
 *   DEEPSEEK_API_KEY — Deepseek API 密钥
 *   MIMO_API_KEY — Mimo API 密钥
 */

import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'

// ─── Provider 配置 ───────────────────────────────────────────

interface ProviderDef {
  id: string
  env: Record<string, string>
}

function getProviders(): ProviderDef[] {
  const deepseekKey = process.env.DEEPSEEK_API_KEY || 'placeholder-deepseek-key'
  // Mimo 需要两个不同的 key：sk- 用于 Anthropic API，tp- 用于 OpenAI API
  const mimoAnthropicKey =
    process.env.MIMO_ANTHROPIC_API_KEY || process.env.MIMO_API_KEY || 'placeholder-mimo-key'
  const mimoOpenaiKey =
    process.env.MIMO_OPENAI_API_KEY || process.env.MIMO_API_KEY || 'placeholder-mimo-key'

  return [
    {
      id: 'acc-deepseek-anthropic',
      env: {
        ANTHROPIC_AUTH_TOKEN: deepseekKey,
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_MODEL: 'deepseek-v4-pro[1m]',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-pro[1m]',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4-flash[1m]',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4-pro[1m]',
      },
    },
    {
      id: 'acc-deepseek-openai',
      env: {
        OPENAI_API_KEY: deepseekKey,
        OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
        OPENAI_MODEL: 'deepseek-v4-pro[1m]',
      },
    },
    {
      id: 'acc-mimo-anthropic',
      env: {
        ANTHROPIC_AUTH_TOKEN: mimoAnthropicKey,
        ANTHROPIC_BASE_URL: 'https://api.xiaomimimo.com/anthropic',
        ANTHROPIC_MODEL: 'mimo-v2.5-pro[1m]',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'mimo-v2.5-pro[1m]',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'mimo-v2.5[1m]',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'mimo-v2.5-pro[1m]',
      },
    },
    {
      id: 'acc-mimo-openai',
      env: {
        OPENAI_API_KEY: mimoOpenaiKey,
        OPENAI_BASE_URL: 'https://token-plan-cn.xiaomimimo.com/v1',
        OPENAI_MODEL: 'mimo-v2.5-pro[1m]',
      },
    },
    {
      id: 'acc-deepseek-pi',
      env: {
        DEEPSEEK_API_KEY: deepseekKey,
        DEEPSEEK_MODEL: 'deepseek-v4-pro[1m]',
      },
    },
  ]
}

// ─── Agent 配置 ──────────────────────────────────────────────

interface AgentDef {
  id: string
  displayName: string
  runtimeType: string
  providerId: string
  description: string
}

function getAgents(): AgentDef[] {
  return [
    {
      id: 'rt-claude',
      displayName: 'Claude (acceptance)',
      runtimeType: 'claude',
      providerId: 'acc-deepseek-anthropic',
      description: 'Acceptance test agent for Claude runtime',
    },
    {
      id: 'rt-codebuddy',
      displayName: 'CodeBuddy (acceptance)',
      runtimeType: 'codebuddy',
      providerId: 'acc-deepseek-openai',
      description: 'Acceptance test agent for CodeBuddy runtime',
    },
    {
      id: 'rt-codex',
      displayName: 'Codex (acceptance)',
      runtimeType: 'codex',
      providerId: 'acc-mimo-openai',
      description: 'Acceptance test agent for Codex runtime',
    },
    {
      id: 'rt-opencode',
      displayName: 'OpenCode (acceptance)',
      runtimeType: 'opencode',
      providerId: 'acc-deepseek-openai',
      description: 'Acceptance test agent for OpenCode runtime',
    },
    {
      id: 'rt-goose',
      displayName: 'Goose (acceptance)',
      runtimeType: 'goose',
      providerId: 'acc-deepseek-anthropic',
      description: 'Acceptance test agent for Goose runtime',
    },
    {
      id: 'rt-kimicode',
      displayName: 'KimiCode (acceptance)',
      runtimeType: 'kimicode',
      providerId: 'acc-deepseek-anthropic',
      description: 'Acceptance test agent for KimiCode runtime',
    },
    {
      id: 'rt-mimocode',
      displayName: 'MiMoCode (acceptance)',
      runtimeType: 'mimocode',
      providerId: 'acc-deepseek-openai',
      description: 'Acceptance test agent for MiMoCode runtime',
    },
    {
      id: 'rt-qwencode',
      displayName: 'QwenCode (acceptance)',
      runtimeType: 'qwencode',
      providerId: 'acc-deepseek-anthropic',
      description: 'Acceptance test agent for QwenCode runtime',
    },
    {
      id: 'rt-pi',
      displayName: 'Pi (acceptance)',
      runtimeType: 'pi',
      providerId: 'acc-deepseek-pi',
      description: 'Acceptance test agent for Pi runtime',
    },
  ]
}

// ─── Stage 配置 ──────────────────────────────────────────────

interface StageDef {
  id: string
  autoComment: string | null
  mentionedAgentIds: string[]
  bossOnly: boolean
}

function getStages(): StageDef[] {
  return [
    { id: 'discussing', autoComment: null, mentionedAgentIds: [], bossOnly: false },
    { id: 'developing', autoComment: null, mentionedAgentIds: [], bossOnly: true },
    { id: 'reviewing', autoComment: null, mentionedAgentIds: [], bossOnly: false },
    { id: 'prmerge', autoComment: null, mentionedAgentIds: [], bossOnly: true },
    { id: 'done', autoComment: null, mentionedAgentIds: [], bossOnly: false },
  ]
}

// ─── 生成空 DB ──────────────────────────────────────────────

function createEmptyDb(dbPath: string): void {
  const dir = dirname(dbPath)
  if (dir && !existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }

  // 创建空 SQLite 文件（daemon 启动时会自动运行 migration 创建完整 schema）
  const db = new Database(dbPath)
  db.close()
  console.log(`Empty DB created: ${dbPath}`)
}

// ─── 插入 seed 数据 ─────────────────────────────────────────

function insertSeedData(dbPath: string): void {
  const db = new Database(dbPath)
  const now = Date.now()

  // 插入 providers
  const insertProvider = db.prepare(
    'INSERT OR REPLACE INTO model_providers (id, env, created_at, updated_at) VALUES (?, ?, ?, ?)',
  )
  for (const p of getProviders()) {
    insertProvider.run(p.id, JSON.stringify(p.env), now, now)
  }

  // 插入 agents
  const insertAgent = db.prepare(
    'INSERT OR REPLACE INTO agents (id, display_name, provider_id, description, runtime_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  for (const a of getAgents()) {
    insertAgent.run(a.id, a.displayName, a.providerId, a.description, a.runtimeType, now, now)
  }

  // 插入 test repo
  db.prepare(
    'INSERT OR REPLACE INTO repos (id, repo_type, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('__runtime_acceptance__', 'test', 'Acceptance test repo', now, now)

  // 插入 stages
  const insertStage = db.prepare(
    'INSERT OR REPLACE INTO stages (id, auto_comment, mentioned_agent_ids, boss_only, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  for (const s of getStages()) {
    insertStage.run(
      s.id,
      s.autoComment,
      JSON.stringify(s.mentionedAgentIds),
      s.bossOnly ? 1 : 0,
      now,
      now,
    )
  }

  db.close()
  console.log(`Seed data inserted:`)
  console.log(`  Providers: ${getProviders().length}`)
  console.log(`  Agents: ${getAgents().length}`)
  console.log(`  Stages: ${getStages().length}`)
}

// ─── CLI ─────────────────────────────────────────────────────

const dbPath = process.argv[2]
if (!dbPath) {
  console.error('Error: db-path argument is required')
  console.error('Usage: npx tsx tests/acceptance/seed.ts <db-path> [--with-data]')
  process.exit(1)
}
createEmptyDb(dbPath)
// 注意：seed 数据需要在 daemon 运行 migration 后才能插入
// run-acceptance.mjs 会先启动 daemon（触发 migration），然后调用 insertSeedData
if (process.argv.includes('--with-data')) {
  insertSeedData(dbPath)
}

export { createEmptyDb, insertSeedData }
