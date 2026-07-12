/**
 * Acceptance Test Seed — 生成验收测试数据库
 *
 * 用法：
 *   npx tsx tests/acceptance/seed.ts [output-path]
 *
 * 默认输出到 /tmp/acceptance-<timestamp>.db
 *
 * 环境变量（从 .env.acceptance 读取）：
 *   DEEPSEEK_API_KEY — Deepseek API 密钥
 *   MIMO_API_KEY — Mimo API 密钥
 */

import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'

// ─── 默认值 ──────────────────────────────────────────────────

const DEFAULT_DB_PATH = `/tmp/acceptance-${Date.now()}.db`

// ─── Provider 配置 ───────────────────────────────────────────

interface ProviderDef {
  id: string
  env: Record<string, string>
}

function getProviders(): ProviderDef[] {
  const deepseekKey = process.env.DEEPSEEK_API_KEY || 'placeholder-deepseek-key'
  const mimoKey = process.env.MIMO_API_KEY || 'placeholder-mimo-key'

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
        ANTHROPIC_AUTH_TOKEN: mimoKey,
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
        OPENAI_API_KEY: mimoKey,
        OPENAI_BASE_URL: 'https://token-plan-cn.xiaomimimo.com/v1',
        OPENAI_MODEL: 'mimo-v2.5-pro[1m]',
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
      providerId: 'acc-deepseek-anthropic',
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

// ─── 生成 DB ─────────────────────────────────────────────────

function generateSeedDb(dbPath: string): void {
  const dir = dirname(dbPath)
  if (dir && !existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }

  const db = new Database(dbPath)
  const now = Date.now()

  // 创建表（使用原生 SQL，避免依赖 drizzle migration）
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_providers (
      id TEXT PRIMARY KEY,
      env TEXT NOT NULL DEFAULT '{}',
      "order" INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL DEFAULT '',
      provider_id TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      runtime_type TEXT NOT NULL DEFAULT 'claude',
      builtin_model TEXT NOT NULL DEFAULT '',
      "order" INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS repos (
      id TEXT PRIMARY KEY,
      repo_type TEXT NOT NULL DEFAULT 'git',
      git_url TEXT,
      branch TEXT DEFAULT 'main',
      description TEXT,
      subdirectory TEXT,
      local_path TEXT,
      allow_init_script INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stages (
      id TEXT PRIMARY KEY,
      auto_comment TEXT,
      mentioned_agent_ids TEXT NOT NULL DEFAULT '[]',
      boss_only INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      num INTEGER NOT NULL,
      repo_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      agent_ids TEXT NOT NULL DEFAULT '[]',
      last_event_id INTEGER,
      related_ids TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER,
      is_recurring INTEGER NOT NULL DEFAULT 0,
      recurrence_rule TEXT,
      dtstart INTEGER,
      last_triggered_at INTEGER,
      recurring_agent_ids TEXT NOT NULL DEFAULT '[]',
      next_run_at INTEGER,
      stage TEXT,
      paused_agent_ids TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS task_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      type TEXT NOT NULL,
      author_id TEXT,
      author_type TEXT,
      author_task_id TEXT,
      created_at INTEGER NOT NULL,
      content TEXT,
      old_title TEXT,
      new_title TEXT,
      agents_added TEXT,
      agents_paused TEXT,
      agents_removed TEXT,
      related_task_id TEXT,
      old_stage TEXT,
      new_stage TEXT
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      workdir TEXT NOT NULL,
      runtime_type TEXT NOT NULL DEFAULT 'claude',
      runtime_session_id TEXT,
      last_consumed_event_id INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      ended_at INTEGER,
      ended_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS data_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      instructions TEXT NOT NULL DEFAULT '',
      env_text TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS __drizzle_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL,
      created_at INTEGER
    );
  `)

  // 插入 providers
  const insertProvider = db.prepare(
    'INSERT INTO model_providers (id, env, created_at, updated_at) VALUES (?, ?, ?, ?)',
  )
  for (const p of getProviders()) {
    insertProvider.run(p.id, JSON.stringify(p.env), now, now)
  }

  // 插入 agents
  const insertAgent = db.prepare(
    'INSERT INTO agents (id, display_name, provider_id, description, runtime_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  for (const a of getAgents()) {
    insertAgent.run(a.id, a.displayName, a.providerId, a.description, a.runtimeType, now, now)
  }

  // 插入 test repo
  db.prepare(
    'INSERT INTO repos (id, repo_type, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('__runtime_acceptance__', 'test', 'Acceptance test repo', now, now)

  // 插入 stages
  const insertStage = db.prepare(
    'INSERT INTO stages (id, auto_comment, mentioned_agent_ids, boss_only, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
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

  // 标记 migration baseline（跳过已有 migration）
  db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
    'acceptance-seed-baseline',
    now,
  )

  db.close()
  console.log(`Seed DB generated: ${dbPath}`)
  console.log(`  Providers: ${getProviders().length}`)
  console.log(`  Agents: ${getAgents().length}`)
  console.log(`  Stages: ${getStages().length}`)
}

// ─── CLI ─────────────────────────────────────────────────────

const dbPath = process.argv[2] || DEFAULT_DB_PATH
generateSeedDb(dbPath)
