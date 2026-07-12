/**
 * 首个提示词 repo 关联数据源注入测试
 *
 * 验证：
 * - repo 关联数据源以 `<repo-data-sources>` 容器 + `<data-source>` 节点形式注入首个提示词
 * - 节点仅含 instructions / env-file 路径 / env-vars 变量名，绝不泄露 env_text 值
 * - 被删数据源（getDataSource 返回 undefined）自动跳过
 * - repoDataSourceIds 为空时不注入容器
 * - env-file 使用 ${BEECODEAI_TASK_DIR} 稳定路径，不含绝对 task 路径
 */
import { describe, expect, it, vi } from 'vitest'
import type { DataSourceRow } from '../../src/db/data-sources'

const { getDataSource } = vi.hoisted(() => ({ getDataSource: vi.fn() }))

const fakeDb = {}

vi.mock('../../src/db/database.js', () => ({
  getDatabase: () => fakeDb,
}))

vi.mock('../../src/db/data-sources.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/data-sources.js')>()
  return { ...actual, getDataSource }
})

import type { TaskEvent } from '../../src/schemas/task-events'
import { formatDataSourceContext } from '../../src/services/event-data-source-context'
import { buildFirstPrompt } from '../../src/services/event-first-prompt'

describe('buildFirstPrompt repo 关联数据源注入', () => {
  it('注入 <repo-data-sources> 容器 + <data-source> 节点，且不含 env_text 值', () => {
    getDataSource.mockImplementation((_db: unknown, id: string): DataSourceRow | undefined => {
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
      repoDataSourceIds: ['ds1', 'deleted-ds'],
    })

    // 容器与节点存在
    expect(prompt).toContain('<repo-data-sources>')
    expect(prompt).toContain('<data-source id="ds1"')
    // 变量名出现（env-vars 列表）
    expect(prompt).toContain('SECRET_KEY')
    expect(prompt).toContain('API_TOKEN')
    // 关键：密钥值绝不出现在 prompt
    expect(prompt).not.toContain('topsecret123')
    expect(prompt).not.toContain('abcdef')
    // 被删数据源被过滤
    expect(prompt).not.toContain('<data-source id="deleted-ds"')
  })

  it('repoDataSourceIds 为空时不注入容器', () => {
    const prompt = buildFirstPrompt([] as TaskEvent[], 'agent1', {
      task: { id: 'task1', title: '任务' },
      repoDataSourceIds: [],
    })
    expect(prompt).not.toContain('<repo-data-sources>')
  })

  it('与任务描述/事件内的临时 @ 数据源格式一致（同用 <data-source> 节点）', () => {
    getDataSource.mockImplementation((_db: unknown, id: string): DataSourceRow | undefined => {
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
      repoDataSourceIds: ['ds_event'],
    })
    // repo 级与事件级节点格式统一（都含 <data-source），靠容器区分
    expect(prompt).toContain('<repo-data-sources>')
    expect(prompt).toContain('<data-source id="ds_event"')
    expect(prompt).not.toContain('val')
  })
})

describe('formatDataSourceContext — env-file 路径契约', () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试断言需要字面量 ${BEECODEAI_TASK_DIR}
  const expectedEnvFileTag = '<env-file>${BEECODEAI_TASK_DIR}/data-sources/my-db.env</env-file>'

  // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试断言需要字面量 ${BEECODEAI_TASK_DIR}
  const expectedCpLine = 'cp ${BEECODEAI_TASK_DIR}/data-sources/my-db.env .env.local'

  it('env-file 标签用稳定路径，CDATA 含绝对路径兜底（KimiCode 兼容）', () => {
    const output = formatDataSourceContext({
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
    // CDATA 包含绝对路径作为兜底（KimiCode 等进程内 runtime 无法解析环境变量）
    expect(output).toContain('/data-sources/my-db.env')
    // 不含密钥值
    expect(output).not.toContain('secret')
    // 包含变量名
    expect(output).toContain('DB_HOST')
    expect(output).toContain('DB_PASS')
    // CDATA 中包含 BEECODEAI_TASK_DIR 说明
    expect(output).toContain('BEECODEAI_TASK_DIR')
  })
})
