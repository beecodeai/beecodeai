import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

const latest = {
  id: 45056,
  title: '【邮件】每日预检',
  status: 'open',
  workflowStage: 'developing',
  isRecurring: true,
  recurringSeriesId: 45039,
  recurrenceRule: 'FREQ=DAILY;INTERVAL=1',
  nextRunAt: 1795330000000,
}

describe('task latest-recurring-instance CLI', () => {
  it('按任务 ID 调用 task/getLatestRecurringInstance 并输出任务视图', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'latest-recurring-instance', '--id', '45043'],
      latest,
    )
    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.request.url).toBe(
      'https://server.example.test/control/api/task/getLatestRecurringInstance',
    )
    expect(requests[0]?.body).toEqual({ id: 45043 })
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded).toMatchObject({
      id: 45056,
      status: 'open',
      isRecurring: true,
      recurringSeriesId: 45039,
    })
  })

  it('缺少 --id 时本地报错，不发请求', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'latest-recurring-instance'],
      latest,
    )
    expect(result.exitCode).toBe(1)
    expect(requests).toHaveLength(0)
    expect(result.stderr).toContain('--id')
  })

  it('命令出现在 task 帮助里并说明返回语义', async () => {
    const { result } = await runWithJsonResponse(['task', '--help'], {})
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('latest-recurring-instance')

    const help = await runWithJsonResponse(['task', 'latest-recurring-instance', '--help'], {})
    expect(help.result.exitCode).toBe(0)
    expect(help.result.stdout).toContain('定位重复任务系列的最新实例')
    expect(help.result.stdout).toContain('isRecurring=true')
  })
})
