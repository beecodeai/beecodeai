/**
 * 编程引擎兼容性检测的纯判定：参数、增量、状态、报告。
 *
 * 编排与子进程在 `run.mjs`。这里不碰文件系统、不跑命令，方便单测锁定判据；
 * 流程解释见同目录 `README.md`（唯一真源）。
 */

export class UsageError extends Error {}

export const USAGE = `用法: bun deploy/engine-compat/run.mjs --env-file=<abs> [options]

  --env-file=<abs>        验收 provider 配置（必填；同时作为 L2 的 --env-file 与 --acceptance-env-file）
  --engines=all|a,b       只测指定引擎，默认 all
  --state=<path>          上一实例的 state.json；缺省 = 全量重测
  --notes=<path>          人工核实结果 JSON：{ "<engine>": { risks, pendingVerifications, fixTaskIds } }
  --report-dir=<dir>      报告输出目录，默认 tmp/engine-compat/<runId>
  --home=<abs>            隔离 HOME（装引擎、跑 L2 都用它）；缺省每次新建临时目录，结束删除
  --keep-home             保留隔离 HOME（调试用）
  --reviewed=a=1.2.3,..   记录「更新日志已审阅到该版本」的引擎，写回 state
  --force                 忽略增量，全部重测
  --no-install            跳过安装，只验证隔离 HOME 里已有的版本
  --concurrency=<n>       引擎间并发，默认 3；安装与 L2 始终串行
  --skip-tests            只探版本，不跑测试（调试用；状态是 probed，不算通过）`

const KNOWN = new Set([
  'env-file',
  'engines',
  'state',
  'notes',
  'report-dir',
  'home',
  'keep-home',
  'reviewed',
  'force',
  'no-install',
  'concurrency',
  'skip-tests',
])

const FLAGS = new Set(['keep-home', 'force', 'no-install', 'skip-tests'])

/** 解析参数；非法参数抛 UsageError（入口据此退出 2）。 */
export function parseArgs(argv) {
  const values = new Map()
  const flags = new Set()
  for (const argument of argv) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(argument)
    if (!match) throw new UsageError(`未知参数: ${argument}\n\n${USAGE}`)
    const [, name, value] = match
    if (!KNOWN.has(name)) throw new UsageError(`未知参数: --${name}\n\n${USAGE}`)
    if (FLAGS.has(name)) {
      if (value !== undefined) throw new UsageError(`--${name} 不接受取值\n\n${USAGE}`)
      flags.add(name)
      continue
    }
    if (value === undefined) throw new UsageError(`--${name} 需要取值\n\n${USAGE}`)
    if (values.has(name)) throw new UsageError(`--${name} 只能指定一次`)
    values.set(name, value)
  }
  const envFile = values.get('env-file')
  if (!envFile || !envFile.startsWith('/')) {
    throw new UsageError(`--env-file 必须是绝对路径\n\n${USAGE}`)
  }
  const reviewed = new Map()
  for (const pair of (values.get('reviewed') ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)) {
    const [id, version] = pair.split('=')
    if (!id || !version) throw new UsageError(`--reviewed 格式应为 <引擎>=<版本>: ${pair}`)
    reviewed.set(id, version)
  }
  const concurrency = Number(values.get('concurrency') ?? '3')
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new UsageError('--concurrency 必须是正整数')
  }
  return {
    envFile,
    requestedEngines: values.get('engines') ?? 'all',
    statePath: values.get('state'),
    notesPath: values.get('notes'),
    reportDir: values.get('report-dir'),
    home: values.get('home'),
    keepHome: flags.has('keep-home'),
    reviewed,
    force: flags.has('force'),
    install: !flags.has('no-install'),
    skipTests: flags.has('skip-tests'),
    concurrency,
  }
}

/** 引擎清单只有一个属主（daemon）；这里只解析选择项并校验。 */
export function selectEngines(requested, available) {
  const engines =
    requested === 'all'
      ? available.map((entry) => entry.id)
      : requested
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean)
  for (const id of engines) {
    if (!available.some((entry) => entry.id === id)) {
      throw new UsageError(
        `未知引擎: ${id}（可用: ${available.map((entry) => entry.id).join(',')}）`,
      )
    }
  }
  return engines
}

/** MiMo 的运行时测试目录是 mimo，其余与 Runtime 类型同名。 */
export function runtimeTestDir(engine) {
  return engine === 'mimocode' ? 'mimo' : engine
}

/**
 * 子进程 CLI 的 install 参数：只有 npm 类引擎能钉版本。
 *
 * 脚本类引擎（kimi/mimo/qwen 的 curl | bash 安装器）不接受版本参数，传了会直接报
 * 「不支持指定版本」——这是首轮全量检测崩在第一个脚本类引擎的原因。
 */
export function installCliArgs(kind, platform, engine, version) {
  return kind === 'npm' && version !== undefined
    ? ['install', platform, engine, version]
    : ['install', platform, engine]
}

/**
 * 从 L2 CLI 的 `Report: <markdown>` 推导同目录的 `report.json`。
 *
 * `Report:` 是给人看的 markdown 路径；机器要读的是同一份报告的结构化形式。
 * 不猜字段、不解析 markdown：只换扩展名，读不到就按「没有报告」处理。
 */
export function l2JsonReportPath(stdout) {
  const markdown = /^Report: (.+)$/m.exec(stdout)?.[1]?.trim()
  if (!markdown) return undefined
  return markdown.endsWith('.md') ? `${markdown.slice(0, -3)}.json` : markdown
}

/**
 * L2 实际测试版本与本轮安装版本的一致性。
 *
 * 返回 undefined 表示没有可比的数据（setup 失败等），不能据此判失败。
 */
export function versionMismatchReason(testedVersion, expectedVersion) {
  if (testedVersion === undefined || expectedVersion === undefined) return undefined
  return testedVersion === expectedVersion
    ? undefined
    : `L2 实际测试版本 ${testedVersion}，本轮安装版本 ${expectedVersion}`
}

/**
 * L2 报告结论：setup 阶段失败是环境问题，不是引擎不兼容。
 *
 * verifier 在 setup 失败时把 report.status 直接写成 setup.status，并把 cases 置空；
 * ComputerOffline 这类错误没有 acceptanceStatus 标记，落到默认值 failed。只看
 * report.status 会把「环境起不来」记成引擎失败并开修复任务。
 */
export function l2Status(report, exitCode) {
  const setupStatus = report?.setup?.status
  if (setupStatus !== undefined && setupStatus !== 'passed') {
    return setupStatus === 'invalid' ? 'invalid' : 'unavailable'
  }
  if (report?.status !== undefined) return report.status
  if (exitCode === 0) return 'passed'
  return exitCode === 3 ? 'unavailable' : 'failed'
}

/**
 * 把批量 L2 suite 里的单引擎条目翻译成脚本的 l2 记录。
 *
 * 批量命令自己负责「setup 失败短路剩余引擎」，脚本只做翻译。suite 里缺该引擎条目
 * （命令崩溃、用法错误、超时）时按环境不可用兜底，并保留原始输出作为失败原因：
 * 没有结论不能记成通过。
 */
export function l2RecordFromSuite(entry, { exitCode, failure } = {}) {
  if (!entry) {
    // 没有条目就没有结论：批量命令即使退出 0（suite.json 缺失、损坏或被清掉），
    // 也不能把「读不到报告」记成通过，否则每日报告会假绿。
    return {
      status: 'unavailable',
      exitCode,
      failure: failure ?? '批量 L2 没有给出这个引擎的 suite 条目',
    }
  }
  const status = l2Status(entry)
  return {
    status,
    exitCode,
    ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
    reportPath: entry.reportMarkdownPath ?? entry.reportJsonPath,
    setupStatus: entry.setup?.status,
    // daemon 实际解析到的版本（verifier 从 computer/runtime-info 取）。
    testedVersion: entry.testedVersion,
    failure: status === 'passed' ? undefined : (entry.setup?.error ?? entry.error ?? failure),
  }
}

/** 返回 'ok'（可跳过）或不能跳过时的原因。 */
export function skipReason(state, engine, latest, options) {
  if (options.force) return undefined
  const previous = state.engines?.[engine]
  if (!previous || !latest) return undefined
  // 增量基准必须是「用户实际会装到的版本」，不是 registry 探测值。
  // qwen 的安装器会装到比 registry 更新的版本；如果拿探测值当基准，
  // 下一轮 registry 没变就会跳过，安装器即使能装到新版本也检测不到。
  if (previous.installedVersion == null) return '缺少上次安装版本'
  if (previous.installedVersion !== latest) {
    return `上次安装 ${previous.installedVersion}，本次探测 ${latest}`
  }
  // skipped 只可能由一轮满足全部跳过条件的判定产生（上次真实测试通过、已审阅、
  // 无待核实项、无未关闭修复任务）；把它当未通过会让版本没变也隔天全量重测。
  if (previous.status !== 'passed' && previous.status !== 'skipped') return '上次未通过'
  // --reviewed 是本次审阅的结论，与上一实例的水位取并集；否则「审阅完才能跳过」
  // 会永远晚一轮生效。
  const reviewedTo = options.reviewed?.get(engine) ?? previous.reviewedTo
  if (reviewedTo !== latest) return '更新日志未审阅到该版本'
  if ((previous.pendingVerifications ?? []).length > 0) return '有未完成的核实项'
  if ((previous.fixTaskIds ?? []).length > 0) return '上次开的修复任务未关闭'
  return 'ok'
}

/** 北京时间的日期：06:00 的实例不能把报告写成前一天。 */
export function shanghaiDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const part = (type) => parts.find((item) => item.type === type)?.value
  return `${part('year')}-${part('month')}-${part('day')}`
}

/**
 * 引擎结论。层次失败要分开：
 * - failed：引擎不兼容（单测/专项/版本不一致/L2 用例失败）；
 * - unavailable：L2 环境起不来（环境类失败，不是引擎问题，不能据此开修复任务）；
 * - pending：自动层过了，但人工核实项没完成（未覆盖不算通过）；
 * - passed / skipped / probed。
 */
export function engineStatus(record) {
  if (record.action === 'probed') return 'probed'
  if (record.unitTests?.status === 'failed') return 'failed'
  if (record.probe?.status === 'failed') return 'failed'
  if (record.l2?.status === 'failed') return 'failed'
  if (record.versionMismatch) return 'failed'
  if (record.l2?.status === 'unavailable' || record.l2?.status === 'invalid') return 'unavailable'
  if (record.error) return 'failed'
  if ((record.pendingVerifications ?? []).length > 0) return 'pending'
  if (record.action === 'skipped') return 'skipped'
  return 'passed'
}

export function isPassing(status) {
  // probed 只是探了版本，没有验证；把它算通过会让 --skip-tests 变成假绿。
  return status === 'passed' || status === 'skipped'
}

/**
 * 把上一实例的人工结论与本轮输入合并。
 *
 * 语义：`--notes` 里明确给出的字段覆盖（空数组 = 清空）；没给就沿用上一实例——
 * 未完成的核实项、未关闭的修复任务和风险表不能被自动测试或「跳过」洗掉。
 */
export function mergeVerification(previous, note) {
  const pendingVerifications = note?.pendingVerifications ?? previous?.pendingVerifications ?? []
  const fixTaskIds = note?.fixTaskIds ?? previous?.fixTaskIds ?? []
  const risks = note?.risks ?? previous?.risks ?? []
  const rounds =
    pendingVerifications.length > 0 ? (previous?.pendingRounds ?? 0) + 1 : 0
  return {
    risks,
    pendingVerifications,
    fixTaskIds,
    pendingRounds: rounds,
  }
}

/** 报告里“需要人处理”的提示：连续 3 轮未覆盖就升级。 */
export const PENDING_ESCALATION_ROUNDS = 3

export function renderMarkdown(report) {
  // 表格单元格不能带换行和竖线：安装失败的 stderr 会把整张表撑坏。
  const cell = (value, limit = 160) => {
    const text = String(value ?? '')
      .replaceAll('|', '\\|')
      .replaceAll(/\s+/g, ' ')
      .trim()
    return text.length > limit ? `${text.slice(0, limit)}…` : text
  }
  const lines = [
    `# 编程引擎兼容性检测 · ${report.date}`,
    '',
    `平台 ${report.platform} · daemon ${report.daemonSha}`,
    `隔离 HOME \`${report.home}\` · 时区 ${report.timeZone}`,
    '',
    '| 引擎 | 最新版 | 结果 | 单测 | L2 | 专项 | 说明 |',
    '|---|---|---|---|---|---|---|',
  ]
  const layer = (value) => {
    if (!value) return '—'
    if (value.status === 'passed') return '通过'
    if (value.status === 'failed') return '失败'
    return value.status === 'unavailable' ? '环境不可用' : value.status
  }
  for (const record of report.engines) {
    // 环境不可用时把原因的最后一行（真正的错误）带进表格，避免读者去翻 JSON。
    const l2Reason =
      record.status === 'unavailable'
        ? record.l2?.failure?.split('\n').filter(Boolean).at(-1)
        : undefined
    const note = (() => {
      if (record.status === 'skipped') return `跳过（${record.skipReason}）`
      // 跳过复测但人工核实没做完：不能只写「已审阅通过」。
      if (record.status === 'pending' && record.action === 'skipped') {
        return '跳过复测，但仍有未完成核实项'
      }
      return (
        record.error ??
        record.versionMismatch ??
        record.skipReason ??
        record.versionDrift ??
        l2Reason ??
        ''
      )
    })()
    lines.push(
      `| ${cell(record.engine)} | ${cell(record.latestVersion ?? '未知')} | ${cell(record.status)} | ` +
        `${layer(record.unitTests)} | ${layer(record.l2)} | ${layer(record.probe)} | ${cell(note)} |`,
    )
  }
  // 风险表是每天要看的决策材料，不能只藏在 report.json / state 里。
  const riskRows = report.engines.filter(
    (record) =>
      (record.risks ?? []).length > 0 || (record.pendingVerifications ?? []).length > 0,
  )
  if (riskRows.length > 0) {
    // 用列表而不是表格：风险往往很长，表格单元格 160 字截断会把决策材料切掉一半。
    lines.push('', '### 风险与核实', '')
    for (const record of riskRows) {
      lines.push(`- **${record.engine}**`)
      for (const risk of record.risks ?? []) lines.push(`  - 风险：${risk}`)
      for (const item of record.pendingVerifications ?? []) lines.push(`  - 未覆盖：${item}`)
    }
  }
  const failures = report.engines.filter((record) => record.status === 'failed')
  const unavailable = report.engines.filter((record) => record.status === 'unavailable')
  const pending = report.engines.filter((record) => record.status === 'pending')
  const probed = report.engines.filter((record) => record.status === 'probed')
  lines.push('')
  if (failures.length > 0) {
    lines.push(
      `需要修复：${failures.map((record) => record.engine).join('、')}（按 SOP 分引擎开独立任务）。`,
    )
  }
  if (unavailable.length > 0) {
    lines.push(
      `L2 环境不可用：${unavailable.map((record) => record.engine).join('、')}。` +
        '这是环境问题，不是引擎不兼容，不要据此开修复任务。',
    )
  }
  if (pending.length > 0) {
    lines.push(
      `未完成核实：${pending
        .map((record) => `${record.engine}（${(record.pendingVerifications ?? []).join('；')}）`)
        .join('、')}。未覆盖不算通过。`,
    )
  }
  const escalated = pending.filter((record) => (record.pendingRounds ?? 0) >= PENDING_ESCALATION_ROUNDS)
  if (escalated.length > 0) {
    lines.push(
      `升级：${escalated
        .map((record) => `${record.engine} 已连续 ${record.pendingRounds} 轮未覆盖`)
        .join('、')}，请负责人决定。`,
    )
  }
  const fixed = report.engines.filter((record) => (record.fixTaskIds ?? []).length > 0)
  if (fixed.length > 0) {
    lines.push(
      `已开修复任务：${fixed
        .map((record) => `${record.engine}（任务 ${record.fixTaskIds.join('、')}）`)
        .join('；')}。`,
    )
  }
  if (probed.length > 0) {
    lines.push(
      `仅探测未验证：${probed.map((record) => record.engine).join('、')}。` +
        'probed 不算通过，不能用这份报告做验收。',
    )
  }
  if (failures.length + unavailable.length + pending.length === 0) {
    if (probed.length > 0) {
      lines.push('结论：本轮仅探测，未验证。')
    } else if (report.engines.length > 0 && report.engines.every((record) => record.status === 'skipped')) {
      lines.push('结论：本轮全部跳过（沿用上次结论，未重新验证）。')
    } else {
      lines.push('结论：本轮全部通过。')
    }
  }
  return `${lines.join('\n')}\n`
}
