/**
 * 首个提示词 repo 关联凭据注入测试
 *
 * 验证：
 * - repo 关联凭据以 `<repo-credentials>` 容器 + `<credential>` 节点形式注入首个提示词
 * - 节点仅含 instructions / env-file 路径 / env-vars 变量名，绝不泄露 env_text 值
 * - 被删凭据（getCredential 返回 undefined）自动跳过
 * - repoCredentialIds 为空时不注入容器
 * - env-file 使用 ${BEECODEAI_TASK_DIR} 稳定路径，不含绝对 task 路径
 */
import { describe, expect, it, vi } from 'vitest'
import type { CredentialRow } from '../../src/db/credentials'

const { getCredential, listCredentialFileMeta } = vi.hoisted(() => ({
  getCredential: vi.fn(),
  listCredentialFileMeta: vi.fn(),
}))

const fakeDb = {}

vi.mock('../../src/db/database.js', () => ({
  getDatabase: () => fakeDb,
}))

vi.mock('../../src/db/credentials.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/credentials.js')>()
  return { ...actual, getCredential, listCredentialFileMeta }
})

import type { TaskEvent } from '../../src/schemas/task-events'
import { formatCredentialContext } from '../../src/services/event-credential-context'
import { buildFirstPrompt } from '../../src/services/event-first-prompt'

describe('buildFirstPrompt repo 关联凭据注入', () => {
  it('注入 <repo-credentials> 容器 + <credential> 节点，且不含 env_text 值', () => {
    getCredential.mockImplementation((_db: unknown, id: string): CredentialRow | undefined => {
      if (id === 'ds1') {
        return {
          id: 'ds1',
          name: '本地环境变量',
          description: '',
          instructions: '用 source .env 加载',
          env_text: 'SECRET_KEY=topsecret123\nAPI_TOKEN=abcdef',
          created_at: 0,
          updated_at: 0,
        }
      }
      return undefined
    })

    const prompt = buildFirstPrompt([] as TaskEvent[], 'agent1', {
      task: { id: 'task1', title: '任务', description: '描述' },
      repoCredentialIds: ['ds1', 'deleted-ds'],
    })

    // 容器与节点存在
    expect(prompt).toContain('<repo-credentials>')
    expect(prompt).toContain('<credential id="ds1"')
    // 变量名出现（env-vars 列表）
    expect(prompt).toContain('SECRET_KEY')
    expect(prompt).toContain('API_TOKEN')
    // 关键：密钥值绝不出现在 prompt
    expect(prompt).not.toContain('topsecret123')
    expect(prompt).not.toContain('abcdef')
    // 被删凭据被过滤
    expect(prompt).not.toContain('<credential id="deleted-ds"')
  })

  it('repoCredentialIds 为空时不注入容器', () => {
    const prompt = buildFirstPrompt([] as TaskEvent[], 'agent1', {
      task: { id: 'task1', title: '任务' },
      repoCredentialIds: [],
    })
    expect(prompt).not.toContain('<repo-credentials>')
  })

  it('与任务描述/事件内的临时 @ 凭据格式一致（同用 <credential> 节点）', () => {
    getCredential.mockImplementation((_db: unknown, id: string): CredentialRow | undefined => {
      if (id === 'ds_event') {
        return {
          id: 'ds_event',
          name: '事件引用',
          description: '',
          instructions: 'i',
          env_text: 'EVT=val',
          created_at: 0,
          updated_at: 0,
        }
      }
      return undefined
    })

    const prompt = buildFirstPrompt([] as TaskEvent[], 'agent1', {
      task: { id: 'task1', title: '任务' },
      repoCredentialIds: ['ds_event'],
    })
    // repo 级与事件级节点格式统一（都含 <credential），靠容器区分
    expect(prompt).toContain('<repo-credentials>')
    expect(prompt).toContain('<credential id="ds_event"')
    expect(prompt).not.toContain('val')
  })
})

describe('formatCredentialContext — env-file 路径契约', () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试断言需要字面量 ${BEECODEAI_TASK_DIR}
  const expectedEnvFileTag = '<env-file>${BEECODEAI_TASK_DIR}/credentials/my-db.env</env-file>'

  // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试断言需要字面量 ${BEECODEAI_TASK_DIR}
  const expectedCpLine = 'cp ${BEECODEAI_TASK_DIR}/credentials/my-db.env .env.local'

  it('env-file 和 cp 示例均使用稳定路径，无绝对路径', () => {
    const output = formatCredentialContext({
      id: 'my-db',
      name: '测试库',
      instructions: '只读',
      env_text: 'DB_HOST=localhost\nDB_PASS=secret',
      taskId: 'task-abc',
    })

    // <env-file> 标签用 ${BEECODEAI_TASK_DIR} 稳定路径
    expect(output).toContain(expectedEnvFileTag)
    // cp 示例也用 ${BEECODEAI_TASK_DIR} 稳定路径
    expect(output).toContain(expectedCpLine)
    // 不含绝对 task 路径
    expect(output).not.toContain('/tasks/task-abc/')
    // 不含密钥值
    expect(output).not.toContain('secret')
    // 包含变量名
    expect(output).toContain('DB_HOST')
    expect(output).toContain('DB_PASS')
    // CDATA 中包含 BEECODEAI_TASK_DIR 说明
    expect(output).toContain('BEECODEAI_TASK_DIR')
  })

  it('使用精简的密钥安全提示，不限制受控文件写入或环境排查', () => {
    const output = formatCredentialContext({
      id: 'my-db',
      name: '测试库',
      instructions: '只读',
      env_text: 'DB_PASS=secret',
      taskId: 'task-abc',
    })

    expect(output).toContain('禁止将密钥写入代码、日志，或提交到代码库。')
    expect(output).toContain('如果要让框架自动加载，执行:')
    expect(output).not.toContain('禁止运行 env/printenv 命令。')
    expect(output).not.toContain('禁止将密钥写入代码、文件、日志或评论。')
    expect(output).not.toContain('Next/Vite/Django')
  })
})

describe('formatCredentialContext — 文件集合路径契约', () => {
  // 稳定路径占位符：避免在字符串字面量中裸写 ${} 触发 lint，用变量拼接
  // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试断言需要字面量 ${BEECODEAI_TASK_DIR}
  const taskDir = '${BEECODEAI_TASK_DIR}'

  it('env 与 files 同时列出，files 路径用稳定相对路径且不含内容', () => {
    const output = formatCredentialContext({
      id: 'vertex',
      name: 'Vertex',
      instructions: '读文件',
      env_text: 'API_ENDPOINT=http://x',
      taskId: 'task-abc',
      files: [{ name: 'service-account.json' }, { name: 'ca.pem' }],
    })

    const expectedEnvFile = `<env-file>${taskDir}/credentials/vertex.env</env-file>`
    const expectedSaFile = `<file name="service-account.json" path="${taskDir}/credentials/vertex/service-account.json"/>`
    const expectedCaFile = `<file name="ca.pem" path="${taskDir}/credentials/vertex/ca.pem"/>`
    expect(output).toContain(expectedEnvFile)
    expect(output).toContain(expectedSaFile)
    expect(output).toContain(expectedCaFile)
    // 不含绝对 task 路径、不含文件内容
    expect(output).not.toContain('/tasks/task-abc/')
    expect(output).not.toContain('service-account内容')
    // 明确提示直接读文件不要 source
    expect(output).toContain('直接读取上述文件路径')
    // 有文件时不再建议 cp .env.local
    expect(output).not.toContain(`cp ${taskDir}/credentials/vertex.env .env.local`)
  })

  it('buildFirstPrompt 注入带 files 的 credential 节点', () => {
    getCredential.mockImplementation((_db: unknown, id: string): CredentialRow | undefined => {
      if (id === 'ds-files') {
        return {
          id: 'ds-files',
          name: '文件凭据',
          description: '',
          instructions: 'i',
          env_text: '',
          created_at: 0,
          updated_at: 0,
        }
      }
      return undefined
    })
    listCredentialFileMeta.mockImplementation(() => [
      {
        id: 1,
        credential_id: 'ds-files',
        name: 'sa.json',
        content_encoding: 'utf8' as const,
        size_bytes: 7,
        created_at: 0,
        updated_at: 0,
      },
    ])

    const prompt = buildFirstPrompt([] as TaskEvent[], 'agent1', {
      task: { id: 'task1', title: '任务' },
      taskCredentialIds: ['ds-files'],
    })

    expect(prompt).toContain('<task-credentials>')
    const expectedDsFile = `<file name="sa.json" path="${taskDir}/credentials/ds-files/sa.json"/>`
    expect(prompt).toContain(expectedDsFile)
    expect(prompt).not.toContain('文件内容泄露')
  })

  it('listCredentialFileMeta 失败时降级为无 files 节点，不破坏提示', () => {
    getCredential.mockImplementation((_db: unknown, id: string): CredentialRow | undefined => {
      if (id === 'ds-err') {
        return {
          id: 'ds-err',
          name: '错误凭据',
          description: '',
          instructions: 'i',
          env_text: 'A=B',
          created_at: 0,
          updated_at: 0,
        }
      }
      return undefined
    })
    listCredentialFileMeta.mockImplementation(() => {
      throw new Error('db broken')
    })

    const prompt = buildFirstPrompt([] as TaskEvent[], 'agent1', {
      task: { id: 'task1', title: '任务' },
      taskCredentialIds: ['ds-err'],
    })

    expect(prompt).toContain('<credential id="ds-err"')
    expect(prompt).not.toContain('<files>')
  })
})
