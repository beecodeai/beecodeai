/**
 * Acceptance Test Seed — 初始化验收测试数据库
 *
 * 用法：
 *   npx tsx tests/acceptance/seed.ts [db-path]
 *
 * 流程：
 *   1. 创建空 SQLite 数据库
 *   2. daemon 启动时会自动运行 drizzle migration 创建完整 schema
 *   3. 本脚本只插入 seed 数据（providers、agents、repo、task、stages）
 *
 * 环境变量（从 .env.acceptance 读取）：
 *   ACCEPTANCE_ANTHROPIC_API_KEY          — Anthropic Messages API 密钥（API Key 必填，其余有默认值）
 *   ACCEPTANCE_OPENAI_API_KEY              — OpenAI Compatible API 密钥
 *   ACCEPTANCE_OPENAI_RESPONSE_API_KEY     — OpenAI Response API 密钥（Codex）
 */

import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import {
  MANAGED_RUNTIME_TYPES,
  type ManagedRuntimeType,
} from '../../src/runtime/managed-runtime-manifest'

export const UI_TASK_FIXTURE = {
  id: 'acc-ui-task',
  num: 1,
  repoId: 'acc-ui-repo',
  title: 'Acceptance UI task',
  description: 'Non-LLM fixture for webapp acceptance tests',
  stage: 'discussing',
} as const

// ─── Provider 配置 ───────────────────────────────────────────

interface ProviderDef {
  id: string
  env: Record<string, string>
}

function getProviders(): ProviderDef[] {
  // ─── 3 套 API，每套 3 个配置项 ─────────────────────────────
  // API Key 从 env 读取（必填），Base URL 和 Model 有默认值
  // 切 provider 只需改 .env.acceptance 中的 KEY，代码不改

  // Anthropic Messages API (Claude, Goose, KimiCode, QwenCode)
  const anthropicKey = process.env.ACCEPTANCE_ANTHROPIC_API_KEY || 'placeholder-anthropic-key'
  const anthropicBaseUrl =
    process.env.ACCEPTANCE_ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic'
  const anthropicModel = process.env.ACCEPTANCE_ANTHROPIC_MODEL || 'deepseek-v4-pro[1m]'

  // OpenAI Compatible API (CodeBuddy, OpenCode, MiMoCode)
  const openaiKey = process.env.ACCEPTANCE_OPENAI_API_KEY || 'placeholder-openai-key'
  const openaiBaseUrl = process.env.ACCEPTANCE_OPENAI_BASE_URL || 'https://api.deepseek.com/v1'
  const openaiModel = process.env.ACCEPTANCE_OPENAI_MODEL || 'deepseek-v4-pro[1m]'

  // OpenAI Response API (Codex)
  // 默认指向 Mimo，因为 DeepSeek 不支持 Responses API
  const responseKey = process.env.ACCEPTANCE_OPENAI_RESPONSE_API_KEY || 'placeholder-response-key'
  const responseBaseUrl =
    process.env.ACCEPTANCE_OPENAI_RESPONSE_BASE_URL || 'https://token-plan-cn.xiaomimimo.com/v1'
  const responseModel = process.env.ACCEPTANCE_OPENAI_RESPONSE_MODEL || 'mimo-v2.5-pro[1m]'

  return [
    {
      id: 'acc-anthropic',
      env: {
        ANTHROPIC_AUTH_TOKEN: anthropicKey,
        ANTHROPIC_BASE_URL: anthropicBaseUrl,
        ANTHROPIC_MODEL: anthropicModel,
        ANTHROPIC_DEFAULT_SONNET_MODEL: anthropicModel,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: anthropicModel.replace('pro', 'flash'),
        ANTHROPIC_DEFAULT_OPUS_MODEL: anthropicModel,
      },
    },
    {
      id: 'acc-openai',
      env: {
        OPENAI_API_KEY: openaiKey,
        OPENAI_BASE_URL: openaiBaseUrl,
        OPENAI_MODEL: openaiModel,
      },
    },
    {
      id: 'acc-response',
      env: {
        OPENAI_API_KEY: responseKey,
        OPENAI_BASE_URL: responseBaseUrl,
        OPENAI_MODEL: responseModel,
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

export const ACCEPTANCE_AGENT_DEFINITIONS = {
  claude: {
    id: 'rt-claude',
    displayName: 'Claude (acceptance)',
    providerId: 'acc-anthropic',
    description: 'Acceptance test agent for Claude runtime',
  },
  codex: {
    id: 'rt-codex',
    displayName: 'Codex (acceptance)',
    providerId: 'acc-response',
    description: 'Acceptance test agent for Codex runtime',
  },
  opencode: {
    id: 'rt-opencode',
    displayName: 'OpenCode (acceptance)',
    providerId: 'acc-openai',
    description: 'Acceptance test agent for OpenCode runtime',
  },
  codebuddy: {
    id: 'rt-codebuddy',
    displayName: 'CodeBuddy (acceptance)',
    providerId: 'acc-openai',
    description: 'Acceptance test agent for CodeBuddy runtime',
  },
  goose: {
    id: 'rt-goose',
    displayName: 'Goose (acceptance)',
    providerId: 'acc-anthropic',
    description: 'Acceptance test agent for Goose runtime',
  },
  mimocode: {
    id: 'rt-mimocode',
    displayName: 'MiMoCode (acceptance)',
    providerId: 'acc-openai',
    description: 'Acceptance test agent for MiMoCode runtime',
  },
  qwencode: {
    id: 'rt-qwencode',
    displayName: 'QwenCode (acceptance)',
    providerId: 'acc-anthropic',
    description: 'Acceptance test agent for QwenCode runtime',
  },
  kimicode: {
    id: 'rt-kimicode',
    displayName: 'KimiCode (acceptance)',
    providerId: 'acc-anthropic',
    description: 'Acceptance test agent for KimiCode runtime',
  },
  pi: {
    id: 'rt-pi',
    displayName: 'Pi (acceptance)',
    providerId: 'acc-openai',
    description: 'Acceptance test agent for Pi runtime',
  },
} satisfies Record<ManagedRuntimeType, Omit<AgentDef, 'runtimeType'>>

function getAgents(): AgentDef[] {
  return MANAGED_RUNTIME_TYPES.map((runtimeType) => ({
    runtimeType,
    ...ACCEPTANCE_AGENT_DEFINITIONS[runtimeType],
  }))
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
  db.prepare(
    'INSERT OR REPLACE INTO repos (id, repo_type, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run(UI_TASK_FIXTURE.repoId, 'git', 'Non-LLM fixture for webapp acceptance tests', now, now)

  // 无 agent/session 的普通任务，只用于真实 UI acceptance；不会触发 LLM runtime。
  db.prepare(
    `INSERT OR REPLACE INTO tasks
      (id, num, repo_id, title, description, status, agent_ids, related_ids, created_at, updated_at, stage)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    UI_TASK_FIXTURE.id,
    UI_TASK_FIXTURE.num,
    UI_TASK_FIXTURE.repoId,
    UI_TASK_FIXTURE.title,
    UI_TASK_FIXTURE.description,
    'open',
    '[]',
    '[]',
    now,
    now,
    UI_TASK_FIXTURE.stage,
  )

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
  console.log('  Repos: 2 (including non-LLM UI fixture)')
  console.log('  Tasks: 1 (non-LLM UI fixture)')
  console.log(`  Stages: ${getStages().length}`)
}

// ─── CLI ─────────────────────────────────────────────────────

function main(): void {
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
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
}

export { createEmptyDb, insertSeedData }
