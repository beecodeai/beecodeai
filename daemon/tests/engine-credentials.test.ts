import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  probeEngineLogin,
  readEngineCredential,
  readEngineCredentialSecret,
} from '../src/runtime/engine-credentials'

const homes: string[] = []

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'engine-credentials-'))
  homes.push(home)
  return home
}

async function write(path: string, content: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content, 'utf8')
}

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })))
})

describe('engine credentials', () => {
  it('reads Codex config key + model + responses provider', async () => {
    const home = await makeHome()
    await write(join(home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-codex' }))
    await write(
      join(home, '.codex', 'config.toml'),
      'model = "gpt-5.6-sol"\nmodel_provider = "relay"\n[model_providers.relay]\nbase_url = "https://relay.example/v1"\nwire_api = "responses"\n',
    )

    const snapshot = await readEngineCredential('codex', { homeDir: home })
    expect(snapshot).toMatchObject({
      state: 'configured',
      origin: 'config',
      modelId: 'gpt-5.6-sol',
      modelApi: 'openai.responses',
      baseUrl: 'https://relay.example/v1',
      canFetchKey: true,
    })
    await expect(readEngineCredentialSecret('codex', { homeDir: home })).resolves.toEqual({
      apiKey: 'sk-codex',
      baseUrl: 'https://relay.example/v1',
      modelId: 'gpt-5.6-sol',
      modelApi: 'openai.responses',
    })
  })

  it('does not mark Codex chat wire as configured', async () => {
    const home = await makeHome()
    await write(join(home, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk' }))
    await write(
      join(home, '.codex', 'config.toml'),
      'model = "m"\nmodel_provider = "p"\n[model_providers.p]\nwire_api = "chat"\n',
    )
    await expect(readEngineCredential('codex', { homeDir: home })).resolves.toMatchObject({
      state: 'none',
    })
  })

  it('reads Codex OAuth as logged-in', async () => {
    const home = await makeHome()
    await write(
      join(home, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'oauth' } }),
    )
    await write(join(home, '.codex', 'config.toml'), 'model = "gpt-5.6-sol"\n')
    await expect(readEngineCredential('codex', { homeDir: home })).resolves.toMatchObject({
      state: 'logged-in',
      origin: 'login',
      modelId: 'gpt-5.6-sol',
      modelApi: 'openai.responses',
      canFetchKey: false,
    })
  })

  it('reads Claude env key and treats missing model as none', async () => {
    const home = await makeHome()
    await write(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_AUTH_TOKEN: 'sk-claude',
          ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
          ANTHROPIC_MODEL: 'deepseek-v4-flash[1m]',
        },
      }),
    )
    await expect(readEngineCredential('claude', { homeDir: home })).resolves.toMatchObject({
      state: 'configured',
      modelId: 'deepseek-v4-flash',
      modelApi: 'anthropic.messages',
      baseUrl: 'https://api.deepseek.com/anthropic',
    })

    await write(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'sk-claude' } }),
    )
    await expect(readEngineCredential('claude', { homeDir: home })).resolves.toMatchObject({
      state: 'none',
    })
  })

  it('reads DSH key as Anthropic deepseek-flash', async () => {
    const home = await makeHome()
    await write(join(home, '.dsh', '.credentials.yaml'), 'refs:\n  DEEPSEEK_API_KEY: sk-dsh\n')
    await expect(readEngineCredential('deepseekharness', { homeDir: home })).resolves.toMatchObject(
      {
        state: 'configured',
        modelId: 'deepseek-flash',
        modelApi: 'anthropic.messages',
        baseUrl: 'https://api.deepseek.com/anthropic',
      },
    )
    await expect(
      readEngineCredentialSecret('deepseekharness', { homeDir: home }),
    ).resolves.toMatchObject({ apiKey: 'sk-dsh', modelApi: 'anthropic.messages' })
  })

  it('prefers the DSH profile base URL over the official endpoint', async () => {
    const home = await makeHome()
    await write(join(home, '.dsh', '.credentials.yaml'), 'refs:\n  DEEPSEEK_API_KEY: sk-dsh\n')
    await write(
      join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
      [
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        '      relay:',
        '        baseURL: https://relay.example/anthropic',
        '',
      ].join('\n'),
    )
    await expect(readEngineCredential('deepseekharness', { homeDir: home })).resolves.toMatchObject(
      {
        state: 'configured',
        modelApi: 'anthropic.messages',
        baseUrl: 'https://relay.example/anthropic',
      },
    )

    const empty = await makeHome()
    await write(join(empty, '.dsh', '.credentials.yaml'), 'refs:\n  DEEPSEEK_API_KEY: sk-dsh\n')
    await write(join(empty, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), '[]\n')
    await expect(
      readEngineCredential('deepseekharness', { homeDir: empty }),
    ).resolves.toMatchObject({ baseUrl: 'https://api.deepseek.com/anthropic' })
  })

  it('parses nested TOML tables through smol-toml', async () => {
    const home = await makeHome()
    await write(
      join(home, '.kimi-code', 'config.toml'),
      [
        '[provider]',
        'api_key = "sk-kimi"',
        'model = "kimi-k2"',
        'base_url = "https://api.moonshot.cn/v1"',
        '',
      ].join('\n'),
    )
    await expect(readEngineCredential('kimicode', { homeDir: home })).resolves.toMatchObject({
      state: 'configured',
      modelId: 'kimi-k2',
      baseUrl: 'https://api.moonshot.cn/v1',
    })
  })

  it('probes OAuth CLIs through an isolated PATH without leaking output', async () => {
    const home = await makeHome()
    const bin = join(home, 'bin')
    await mkdir(bin, { recursive: true })
    const codex = join(bin, 'codex')
    const originalPath = process.env.PATH
    process.env.PATH = `${bin}:${originalPath ?? ''}`
    try {
      await writeFile(codex, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      await expect(probeEngineLogin('codex')).resolves.toMatchObject({ ok: true })

      await writeFile(codex, '#!/bin/sh\necho "login required" >&2\nexit 1\n', { mode: 0o755 })
      await expect(probeEngineLogin('codex')).resolves.toMatchObject({
        ok: false,
        code: 'LoginExpired',
      })

      await writeFile(codex, '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 })
      await expect(probeEngineLogin('codex', { timeoutMs: 100 })).resolves.toMatchObject({
        ok: false,
        code: 'Timeout',
      })

      // 继承环境里的 provider Key 不能替 OAuth 登录态「假通过」。
      await writeFile(
        codex,
        '#!/bin/sh\nif [ -n "$OPENAI_API_KEY" ]; then exit 0; fi\necho "login required" >&2\nexit 1\n',
        { mode: 0o755 },
      )
      const previousKey = process.env.OPENAI_API_KEY
      process.env.OPENAI_API_KEY = 'sk-inherited'
      try {
        await expect(probeEngineLogin('codex')).resolves.toMatchObject({
          ok: false,
          code: 'LoginExpired',
        })
      } finally {
        if (previousKey === undefined) delete process.env.OPENAI_API_KEY
        else process.env.OPENAI_API_KEY = previousKey
      }
    } finally {
      process.env.PATH = originalPath
    }
  })

  it('never reads CodeBuddy and returns none for missing homes', async () => {
    const home = await makeHome()
    await expect(readEngineCredential('codebuddy', { homeDir: home })).resolves.toMatchObject({
      state: 'none',
    })
    await expect(readEngineCredential('qwencode', { homeDir: home })).resolves.toMatchObject({
      state: 'none',
    })
  })
})
