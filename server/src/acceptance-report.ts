import type {
  AcceptanceCaseRecord,
  AcceptanceRunRecord,
  AcceptanceSummary,
} from './acceptance-contract.js'

export interface AcceptanceReport {
  run: AcceptanceRunRecord
  cases: AcceptanceCaseRecord[]
  summary: AcceptanceSummary
  markdown: string
}

function summaryFor(run: AcceptanceRunRecord, cases: AcceptanceCaseRecord[]): AcceptanceSummary {
  if (run.detailPrunedAt !== null) return run.summary
  return {
    total: cases.length,
    passed: cases.filter((item) => item.status === 'passed').length,
    failed: cases.filter((item) => item.status === 'failed').length,
    formalEligible: run.summary.formalEligible,
  }
}

function tableText(value: string): string {
  return value.replaceAll('|', '\\|').replaceAll('\n', '<br>')
}

function targetLabel(run: AcceptanceRunRecord, item: AcceptanceCaseRecord): string {
  const index = item.scope === 'target' ? item.targetIndex : item.representativeTargetIndex
  if (index === null) return `Computer ${item.computerId ?? 'unknown'}`
  const target = run.targets[index]
  if (!target) return `Target ${index}`
  return `${target.computerId}/${target.runtimeType}`
}

function modelLabel(target: AcceptanceRunRecord['targets'][number]): string {
  return target.model.kind === 'provider'
    ? `provider:${target.model.providerId}`
    : `builtin:${target.model.modelId}`
}

function renderMarkdown(
  run: AcceptanceRunRecord,
  cases: AcceptanceCaseRecord[],
  summary: AcceptanceSummary,
): string {
  const reproduction = [
    '',
    '## 复现',
    '',
    `在验收中心使用本报告的 targets、\`${run.profile}\` profile 与 ${run.rounds} 轮重新发起；新 run 必须重新实时校验环境身份，不复用本报告的旧环境指纹。`,
  ]
  const lines = [
    `# Runtime suite 验收报告 #${run.id}`,
    '',
    `- 状态：\`${run.status}\``,
    `- Profile：\`${run.profile}\`，轮数：${run.rounds}`,
    `- 结果：${summary.passed} passed / ${summary.failed} failed / ${summary.total} total`,
    `- Formal：${summary.formalEligible ? 'eligible' : 'not eligible'}`,
    `- Server Build ID：\`${run.environment.serverBuildId ?? 'unknown'}\``,
    `- Cleanup retries：${run.cleanup.failureCount}`,
    `- Cleanup confirmed at：${run.cleanup.confirmedAt ?? 'pending'}`,
    ...(run.cleanup.lastFailure
      ? [
          `- Last cleanup failure：\`${tableText(run.cleanup.lastFailure.error.code)}\` at ${run.cleanup.lastFailure.at} — ${tableText(run.cleanup.lastFailure.error.message ?? '')}`,
        ]
      : []),
    '',
    '## 环境',
    '',
    '| Computer | Platform | Runtimes | Daemon Build ID | Instance ID |',
    '|---|---|---|---|---|',
    ...run.environment.computers.map(
      (computer) =>
        `| ${computer.computerId} | \`${tableText(`${computer.platform}/${computer.arch}`)}\` | ${computer.runtimes.map((runtime) => `\`${tableText(`${runtime.runtimeType}@${runtime.version ?? 'unknown'}`)}\``).join(', ')} | \`${tableText(computer.buildId ?? 'unknown')}\` | \`${tableText(computer.instanceId)}\` |`,
    ),
    '',
    '## Targets',
    '',
    '| Index | Computer | Runtime | Model |',
    '|---:|---:|---|---|',
    ...run.targets.map(
      (target, index) =>
        `| ${index} | ${target.computerId} | \`${target.runtimeType}\` | \`${tableText(modelLabel(target))}\` |`,
    ),
    '',
    '## Cases',
    '',
  ]
  if (run.detailPrunedAt !== null) {
    lines.push('详细 case 已按保留策略清理；以上汇总为运行结束时冻结事实。')
    lines.push(...reproduction)
    return `${lines.join('\n')}\n`
  }
  lines.push('| Target | Round | Scenario | Status | Error |', '|---|---:|---|---|---|')
  for (const item of cases) {
    lines.push(
      `| ${tableText(targetLabel(run, item))} | ${item.round ?? '-'} | \`${item.scenario}\` | ${item.status} | ${tableText(item.error?.code ?? '')} |`,
      '',
      `### Case ${item.id}: ${item.scenario}`,
      '',
      item.prompt,
      '',
      '```json',
      JSON.stringify({ evidence: item.evidence, error: item.error }, null, 2),
      '```',
      '',
    )
  }
  lines.push(...reproduction)
  return `${lines.join('\n').trimEnd()}\n`
}

export function buildAcceptanceReport(input: {
  run: AcceptanceRunRecord
  cases: AcceptanceCaseRecord[]
}): AcceptanceReport {
  const summary = summaryFor(input.run, input.cases)
  return {
    run: input.run,
    cases: input.cases,
    summary,
    markdown: renderMarkdown(input.run, input.cases, summary),
  }
}
