import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { WORKFLOW_ACTION_LABELS, WORKFLOW_STAGE_LABELS } from '../../src/workflow-labels.js'

/** 从 webapp 源文件的对象字面量里解析 key: 'value' 对（键可带引号或不带）。 */
function parseLabels(source: string, exportName: string): Record<string, string> {
  const start = source.indexOf(`export const ${exportName}`)
  if (start < 0) throw new Error(`missing ${exportName}`)
  const open = source.indexOf('{', start)
  const close = source.indexOf('}', open)
  if (open < 0 || close < 0) throw new Error(`missing object for ${exportName}`)
  const body = source.slice(open + 1, close)
  const result: Record<string, string> = {}
  const pattern = /(?:'([^']+)'|([A-Za-z_$][\w$]*))\s*:\s*'((?:[^'\\]|\\.)*)'/g
  for (const match of body.matchAll(pattern)) {
    const key = match[1] ?? match[2]
    if (key === undefined || match[3] === undefined) continue
    result[key] = match[3]
  }
  return result
}

const webappSource = readFileSync(
  new URL('../../../webapp/src/lib/task-workflow.ts', import.meta.url),
  'utf8',
)

describe('workflow 标签与 webapp 一致', () => {
  it('动作标签逐项相等', () => {
    expect(parseLabels(webappSource, 'WORKFLOW_ACTION_LABELS')).toEqual({
      ...WORKFLOW_ACTION_LABELS,
    })
  })

  it('阶段标签逐项相等', () => {
    expect(parseLabels(webappSource, 'WORKFLOW_STAGE_LABELS')).toEqual({
      ...WORKFLOW_STAGE_LABELS,
    })
  })
})
