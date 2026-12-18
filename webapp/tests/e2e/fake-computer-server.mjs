import http from 'node:http'
import { WebSocketServer } from 'ws'

const port = Number(process.env.FAKE_SERVER_PORT || 19630)
const host = process.env.FAKE_SERVER_HOST || '127.0.0.1'
const acceptance = process.env.FAKE_SERVER_ACCEPTANCE === '1'
let offline = false
let ownership = false
let computer = null

/** daemon 升级场景：null=默认，否则由 /__test/daemon-upgrade 置位。 */
let daemonUpgrade = null

const FAKE_BUILD_ID = '20260816051456-6a335a4155d9'

/** computer/list|get 的 item 现在带 daemon 升级字段（J3/J4 合同）。 */
function withDaemonFields(item) {
  return {
    daemonInstalledBuildId: null,
    daemonSyncStatus: null,
    daemonLatestBuildId: null,
    ...item,
  }
}

/**
 * 按 id 解析电脑：computer 是 /api/computer/create 的单例，
 * computers 是 enableTaskSessionFixtures() 与 acceptance 预置。
 * status 是按任意 id 查询的接口，不能只看单例。
 */
function findComputer(id) {
  if (computer && computer.id === Number(id)) return computer
  return computers.find((item) => item.id === Number(id)) ?? null
}
let computers = acceptance
  ? [
      {
        id: 901,
        name: 'BPR 5 验收电脑',
        ownerUserId: 1,
        ownerDisplayName: 'Human Tester',
        reachability: 'online',
        lastSeenAt: 1,
        daemonInstalledBuildId: FAKE_BUILD_ID,
        deletedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
  : []
let agents = acceptance
  ? [
      {
        id: 801,
        computerId: 901,
        name: 'BPR 5 Agent',
        description: '中心 Agent 验收数据',
        runtimeType: 'claude',
        providerId: null,
        builtinModel: '',
        modelId: null,
        modelApi: null,
        reasoningEffort: null,
        toolsMode: null,
        order: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
  : []
let repos = acceptance
  ? [
      {
        id: 701,
        teamId: 1,
        name: 'BPR 5 Repo',
        repoType: 'git',
        computerId: null,
        gitUrl: 'https://example.invalid/bpr5.git',
        branch: 'main',
        description: 'BPR 5 acceptance',
        subdirectory: null,
        allowInitScript: false,
        initSource: 'repo_file',
        workdirCacheSource: 'repo_file',
        createdAt: 1,
        updatedAt: 1,
      },
    ]
  : []
let taskSession = acceptance
let taskSearch = false
let searchManagement = false
let searchManagementState = 'normal'
let searchManagementAvailable = null
let searchManagementActiveIndex = null
let searchManagementConfigError = null
let searchRebuildFailed = false
let searchRebuildSucceeded = false
let searchRebuildNoProgress = false
let searchConfig = null
let searchConfigEnv = {}
const serverConfigFields = {
  BEECODEAI_SERVER_MEILISEARCH_URL: 'url',
  BEECODEAI_SERVER_MEILISEARCH_API_KEY: 'apiKey',
  BEECODEAI_SERVER_MEILISEARCH_INDEX: 'indexName',
}
let sessionVisuals = false
let messageStoreMissing = false
let prComputerVisuals = false
let prMergeUnknown = false
let prMergeDelayMs = 0
let prMergeFail = false
let prSkipComputerSelection = false
let prTwoLinks = false
/** 测试可控的 PR 平台状态：url -> 'merged' | 'closed'。 */
let prStates = new Map()
// 43293 Skills 页面验收开关：FAKE_SKILL_VISUALS=1 提供列表/正文数据
const skillVisuals = process.env.FAKE_SKILL_VISUALS === '1'
let pinnedVisualTaskIds = new Set([81, 82, 85])
let gooseMessages = false
let dshMessages = false
let piMessages = false
let circuitBreakerNotice = false
let codeBuddyAuthenticated = false
let codeBuddyAuthMode = 'succeeded'
let codeBuddyProbeMode = 'ok'
let codeBuddyModelOptionsError = false
let codeBuddyModelsEmpty = false
let codeBuddyModelOptionsThrow = false
/** CodeBuddy 未安装：modelOptions 返回 status=not-installed，不启 CLI。 */
let codeBuddyUnavailable = false
/** 17 个模型：验证选择器内部滚动与弹层高度上限。 */
let codeBuddyManyModels = false
/** 自配模型 fixture：开启后 provider 列表有一条可选的模型（默认关闭，保持首跑 agentCount/providerCount=0）。 */
let providerFixture = false
let codeBuddyInstallMode = 'success'
let codeBuddyLinkTtlMs = 60_000
let taskEventVersion = 1
let crossTaskComment = false
let humanInitialized = true
let rejectNextAuthenticated = false
let humanUsers = [
  {
    id: 1,
    account: 'human@example.test',
    displayName: 'Human Tester',
    status: 'active',
    isSuperAdmin: true,
    createdAt: 1,
    updatedAt: 1,
  },
]
let accountActions = [
  {
    id: 1,
    actionType: 'invite',
    status: 'pending',
    account: 'invitee@example.test',
    userId: null,
    expiresAt: Date.now() + 604_800_000,
    consumedAt: null,
    revokedAt: null,
    createdByUserId: 1,
    createdAt: 1,
  },
]
let nextActionId = 2
let validHumanSessions = new Set(['fake-session'])
let nextHumanSessionId = 1
let nextFileAccessId = 1
let fileAccessRefs = new Map()
let wsSocketsByToken = new Map()
const requests = []
let wsConnections = 0

function canonicalFilePath(ref) {
  if (ref.startsWith('mention://attachment/')) {
    return `/api/attachment/${ref.slice('mention://attachment/'.length)}`
  }
  if (ref.startsWith('mention://workfile/')) {
    return `/api/workfile/${ref.slice('mention://workfile/'.length)}`
  }
  return null
}

/** 假 Server 的附件/Workfile 内容唯一来源：二进制 GET 与 file/getMetadata 共用。 */
function fileAccessPayload(ref) {
  if (acceptance && ref === 'mention://attachment/1.txt') {
    return {
      mediaType: 'text/plain',
      body: Buffer.from('central Attachment acceptance content\n'),
      filename: 'note.txt',
    }
  }
  if (taskSession && ref === 'mention://workfile/2/901.md') {
    const body = taskEventVersion > 1 ? '# 实时报告\n\n第二版内容' : '# 实时报告\n\n第一版内容'
    return {
      mediaType: 'text/markdown; charset=utf-8',
      body: Buffer.from(body),
      filename: 'report.md',
    }
  }
  if (taskSession && ref === 'mention://workfile/2/902.png') {
    return {
      mediaType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
      filename: 'shot.png',
    }
  }
  if (prComputerVisuals && ref === prAttachmentRef) {
    return {
      mediaType: 'text/markdown; charset=utf-8',
      body: Buffer.from(prAttachmentMarkdown),
      filename: 'proposal.md',
    }
  }
  return null
}

const resource = {
  isolation: 'cgroup',
  fallbackReason: null,
  systemMemory: { totalBytes: 8_000_000_000, availableBytes: 3_040_000_000, usedPercent: 62 },
  guard: {
    psi: { memory: 'ok', io: 'ok' },
    limits: { cpuCores: 4, memoryHighBytes: 4_294_967_296, memoryMaxBytes: 8_589_934_592 },
  },
  disk: {
    status: 'ok',
    path: '/',
    totalBytes: 100_000,
    availableBytes: 60_000,
    usedBytes: 40_000,
    warningPercent: 80,
    blockPercent: 95,
    usedPercent: 40,
  },
  btrfs: {
    health: { status: 'not_btrfs', path: '/' },
  },
  thermal: { sensors: [] },
  activeSessionCount: 0,
  sessions: [],
  heavyWorkloads: [],
}

const runtimeInfo = {
  items: [
    {
      type: 'claude',
      supportsBuiltinModels: true,
      included: true,
      execution: 'externalProduct',
      deliveryLevel: 'required',
      registered: true,
      availability: 'available',
      installable: true,
      installing: false,
      version: 'test',
    },
    {
      type: 'deepseekharness',
      supportsBuiltinModels: false,
      included: true,
      execution: 'externalProduct',
      deliveryLevel: 'required',
      registered: true,
      availability: 'available',
      installable: true,
      installing: false,
    },
    {
      type: 'codebuddy',
      supportsBuiltinModels: true,
      included: true,
      execution: 'externalProduct',
      deliveryLevel: 'bestEffort',
      registered: true,
      availability: 'available',
      installable: true,
      installing: false,
      version: '2.143.0',
    },
    {
      type: 'codex',
      supportsBuiltinModels: false,
      included: true,
      execution: 'externalProduct',
      deliveryLevel: 'required',
      registered: true,
      availability: 'unavailable',
      unavailableReason: 'codex 未安装或无法启动',
      installable: true,
      installing: false,
    },
    {
      type: 'pi',
      supportsBuiltinModels: true,
      included: true,
      execution: 'externalProduct',
      deliveryLevel: 'required',
      registered: true,
      availability: 'available',
      installable: true,
      installing: false,
      version: '1.5.1',
    },
  ],
}

const visualSessions = [
  ['preparing', 'active', 'task_lifecycle', 1],
  ['idle', 'active', 'task_lifecycle', 1],
  ['turn_running', 'active', 'task_lifecycle', 1],
  ['turn_running', 'ended', 'close', 1],
  ['ended', 'ended', 'close', 1],
  ['ended', 'ended', 'abandon', 1],
  ['failed', 'active', 'task_lifecycle', 1],
  ['idle', 'active', 'task_lifecycle', 2],
  ['background_running', 'active', 'task_lifecycle', 1],
].map(([lastStatus, desiredState, desiredReason, computerId], index) => ({
  id: 201 + index,
  taskId: 81,
  agentId: 101 + index,
  computerId,
  desiredState,
  desiredReason,
  lastStatus,
  lastStatusAt: 1000 + index,
  createdAt: 1000 + index,
  updatedAt: 1000 + index,
  desiredEndedAt: desiredState === 'ended' ? 2000 + index : null,
}))

const recurringVisualSession = {
  ...visualSessions[0],
  id: 283,
  taskId: 83,
  lastStatus: 'turn_running',
}

const pausedVisualSession = {
  ...visualSessions[4],
  id: 286,
  taskId: 86,
  agentId: 108,
  computerId: 2,
  desiredState: 'ended',
  desiredReason: 'agent_paused',
  lastStatus: 'idle',
  desiredEndedAt: 2000,
}

const gooseMessageEvents = [
  {
    type: 'UserPrompt',
    sessionId: 41,
    seq: 1,
    data: { text: '请检查 Goose 工具结果与 Runtime 恢复状态。' },
  },
  sdkEvent(2, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'goose-shell-success',
          name: 'Bash',
          input: { command: "printf 'GOOSE_SHELL_OK\\n'" },
        },
      ],
    },
    parent_tool_use_id: null,
  }),
  sdkEvent(3, toolResult('goose-shell-success', 'GOOSE_SHELL_OK\nexit code: 0', false)),
  sdkEvent(4, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'goose-shell-failure',
          name: 'Bash',
          input: { command: "sh -c 'echo GOOSE_FAILURE >&2; exit 7'" },
        },
      ],
    },
    parent_tool_use_id: null,
  }),
  sdkEvent(5, toolResult('goose-shell-failure', 'GOOSE_FAILURE\nexited with code 7', true)),
  sdkEvent(6, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'goose-shell-read',
          name: 'Bash',
          input: { command: "rg 'READ_MARKER' fixture.txt && sed -n '2p' fixture.txt" },
        },
      ],
    },
    parent_tool_use_id: null,
  }),
  sdkEvent(
    7,
    toolResult(
      'goose-shell-read',
      `2:READ_MARKER_614\nREAD_MARKER_614\n${'x'.repeat(5000)}`,
      false,
    ),
  ),
  sdkEvent(8, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'historical-read',
          name: 'Read',
          input: { file_path: '/workspace/legacy.txt', line: 1, limit: 20 },
        },
      ],
    },
    parent_tool_use_id: null,
  }),
  sdkEvent(9, toolResult('historical-read', 'HISTORICAL_READ_REPAIRED', false)),
  {
    type: 'SessionTerminated',
    sessionId: 41,
    seq: 10,
    data: { reason: 'closed', closeCause: 'idle_timeout' },
  },
  {
    type: 'UserPrompt',
    sessionId: 41,
    seq: 11,
    data: { text: '请继续处理并验证同一 Session 自动恢复。'.repeat(120) },
  },
  sdkEvent(12, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: '运行实例已恢复，Session 继续工作。' }],
    },
    parent_tool_use_id: null,
  }),
  sdkEvent(13, {
    type: 'tool_progress',
    tool_use_id: 'goose-shell-read',
    elapsed_time_seconds: 3.7,
  }),
].map((event) => ({
  ...event,
  timestamp: Date.UTC(2026, 8, 15, 8, 34, 20) + event.seq * 1000,
}))

function dshEnvelope(text) {
  return JSON.stringify({ content: { text, type: 'text' }, type: 'content' })
}

const dshMessageEvents = [
  {
    type: 'UserPrompt',
    sessionId: 41,
    seq: 1,
    data: { text: '跑一段 DSH run_code 并汇总结果。' },
  },
  sdkEvent(2, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'dsh-run-code-1',
          name: 'run_code',
          input: {
            code: "\nconst r = await tools.bash({ command: 'npm run format 2>&1 | tail -20', description: 'Apply biome formatting', workdir: 'server', timeoutMs: 300000 });\nconsole.log('FORMAT exit', r.exitCode);\nconsole.log(r.stdout.text);\nconsole.log(r.stderr.text.slice(-2000));\n",
            description: 'Apply server formatting',
          },
        },
      ],
    },
    parent_tool_use_id: null,
  }),
  sdkEvent(
    3,
    toolResult(
      'dsh-run-code-1',
      dshEnvelope(
        'FORMAT exit 0\n\n> beecodeai-server@0.1.0 format\n> biome format --write .\n\nFormatted 204 files in 61ms. Fixed 5 files.\n\n',
      ),
      false,
    ),
  ),
  sdkEvent(4, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'dsh-bash-1',
          name: 'bash',
          input: { command: 'ls -la', description: 'List files' },
        },
      ],
    },
    parent_tool_use_id: null,
  }),
  sdkEvent(5, toolResult('dsh-bash-1', dshEnvelope('total 0\ndrwxr-xr-x  1 user user'), false)),
  {
    type: 'TurnEnded',
    sessionId: 41,
    seq: 6,
    data: { outcome: 'completed' },
  },
].map((event) => ({
  ...event,
  timestamp: Date.UTC(2026, 8, 17, 9, 0, 0) + event.seq * 1000,
}))

const piMessageEvents = [
  {
    type: 'UserPrompt',
    sessionId: 41,
    seq: 1,
    data: { text: '读一下计划文件，再改两处代码。' },
  },
  sdkEvent(2, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'pi-read-1',
          name: 'read',
          input: { path: '/home/ubuntu/project/docs/plan.md' },
        },
      ],
    },
    parent_tool_use_id: null,
  }),
  sdkEvent(3, toolResult('pi-read-1', '# 计划\n\n第一步：读代码\n第二步：改配置', false)),
  sdkEvent(4, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'pi-write-1',
          name: 'write',
          input: {
            path: '/home/ubuntu/project/src/answer.ts',
            content: 'const answer = 42\n',
          },
        },
      ],
    },
    parent_tool_use_id: null,
  }),
  sdkEvent(
    5,
    toolResult('pi-write-1', 'Successfully wrote to /home/ubuntu/project/src/answer.ts', false),
  ),
  sdkEvent(6, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'pi-edit-1',
          name: 'edit',
          input: {
            path: '/home/ubuntu/project/src/config.ts',
            edits: [
              { oldText: 'const oldA = 1', newText: 'const newA = 2' },
              { oldText: 'const oldB = 3', newText: 'const newB = 4' },
            ],
          },
        },
      ],
    },
    parent_tool_use_id: null,
  }),
  sdkEvent(7, toolResult('pi-edit-1', 'Edited /home/ubuntu/project/src/config.ts', false)),
  sdkEvent(8, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'pi-codemode-1',
          name: 'codemode',
          input: {
            code: 'const files = await tools.bash({ command: "ls" })\ntext(files.output)',
          },
        },
      ],
    },
    parent_tool_use_id: null,
  }),
  sdkEvent(
    9,
    toolResult(
      'pi-codemode-1',
      'Script completed\nWall time 0.1 seconds\nOutput:\nREADME.md\nsrc',
      false,
    ),
  ),
  {
    type: 'TurnEnded',
    sessionId: 41,
    seq: 10,
    data: { outcome: 'completed' },
  },
].map((event) => ({
  ...event,
  timestamp: Date.UTC(2026, 10, 16, 4, 0, 0) + event.seq * 1000,
}))

function sdkEvent(seq, data) {
  return { type: 'SDKMessage', sessionId: 41, seq, data }
}

function toolResult(toolUseId, content, isError) {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError }],
    },
    parent_tool_use_id: null,
  }
}

function visualTask() {
  return {
    id: 81,
    repoId: 91,
    // 单用户测试宿主：默认「我的任务」客户端筛选要求归属字段。
    createdByUserId: 1,
    // 负责人分支（UserRoundCheck）需要一张有归属的卡片；无负责人（显示创建人）由 regularNoAgentTask 成对覆盖。
    ownerUserId: 1,
    description: '',
    title: 'Session 状态视觉验收',
    status: 'open',
    agentIds: visualSessions.map((session) => session.agentId),
    pausedAgentIds: [],
    executorAgentId: 101,
    reviewerAgentId: 102,
    workflowStage: 'reviewing',
    privilegedMode: true,
    pinnedAt: pinnedVisualTaskIds.has(81) ? 1 : null,
    autoFollowUpEnabled: true,
    lastEventId: 1,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
  }
}

function prComputerVisualTask() {
  return {
    id: 95,
    repoId: 95,
    createdByUserId: 1,
    title: 'PR Computer 选择视觉验收',
    status: 'open',
    agentIds: [151],
    pausedAgentIds: [],
    executorAgentId: 151,
    reviewerAgentId: null,
    workflowStage: 'developing',
    privilegedMode: false,
    pinnedAt: null,
    autoFollowUpEnabled: false,
    lastEventId: 952,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
  }
}

const prAttachmentRef = 'mention://attachment/1.md'
const prAttachmentMarkdown =
  '# 合并报告\n\n[PR #42](https://github.com/acme/app/pull/42)\n\n等待平台确认。\n'

function prExecutionComputer() {
  return {
    computerId: 92,
    name: 'Work MacBook',
    mode: 'global',
    source: 'explicit_selection',
  }
}

function prComputerSnapshot() {
  return {
    title: 'Scope PR operations to the Human Computer',
    state: 'open',
    author: 'developer',
    isDraft: false,
    head: { label: 'feature/pr-computer', sha: 'abc123' },
    base: { label: 'main' },
    updatedAt: Date.now(),
    mergeable: true,
    mergeState: 'mergeable',
    mergeConditions: [],
    changeSummary: {
      status: 'available',
      commitCount: 2,
      changedFileCount: 8,
      deletedFileCount: 0,
      addedLineCount: 210,
      deletedLineCount: 34,
      lowerBoundFields: [],
    },
    lastRefreshedAt: Date.now(),
    executionComputer: prExecutionComputer(),
  }
}

function recurringWaitingTask() {
  return {
    id: 82,
    repoId: 91,
    createdByUserId: 1,
    title: '每日需求整理',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: true,
    pinnedAt: pinnedVisualTaskIds.has(82) ? 1 : null,
    autoFollowUpEnabled: true,
    lastEventId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    closedAt: null,
    isRecurring: true,
    recurrenceRule: 'FREQ=DAILY',
    dtstart: Date.now(),
    recurringAgentIds: [101],
  }
}

function recurringRunningTask() {
  return {
    ...recurringWaitingTask(),
    id: 83,
    title: '每周质量巡检与跨仓依赖健康状态跟踪',
    agentIds: [101],
    executorAgentId: 101,
    workflowStage: 'developing',
    privilegedMode: false,
    pinnedAt: pinnedVisualTaskIds.has(83) ? 1 : null,
    recurrenceRule: 'FREQ=WEEKLY',
    lastEventId: 1,
  }
}

function regularNoAgentTask() {
  return {
    ...visualTask(),
    ownerUserId: null,
    id: 84,
    title: '暂无 Agent 的待办任务',
    agentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    pinnedAt: pinnedVisualTaskIds.has(84) ? 1 : null,
    autoFollowUpEnabled: false,
    lastEventId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
}

function regularClosedTask() {
  return {
    ...regularNoAgentTask(),
    id: 85,
    title: '已完成的历史任务',
    status: 'closed',
    workflowStage: 'done',
    pinnedAt: pinnedVisualTaskIds.has(85) ? 1 : null,
    createdAt: 1,
    updatedAt: 1,
    closedAt: 1,
  }
}

function pausedAgentTask() {
  return {
    ...regularNoAgentTask(),
    id: 86,
    title: '已停用 Agent 的任务',
    pausedAgentIds: [108],
    executorAgentId: 108,
    workflowStage: 'discussing',
    pinnedAt: null,
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
    })
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {})
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function sendBinary(res, contentType, body) {
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': body.length,
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'Content-Length',
  })
  res.end(body)
}

function send(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization,content-type,x-request-id',
  })
  res.end(JSON.stringify(value))
}

function taskListPage(items, params) {
  const filtered = items.filter(
    (task) =>
      (params.status === undefined || task.status === params.status) &&
      (params.repoId === undefined || task.repoId === params.repoId) &&
      (!Array.isArray(params.repoIds) || params.repoIds.includes(task.repoId)) &&
      (params.isRecurring === undefined || task.isRecurring === params.isRecurring),
  )
  // 真实 task/list 的列表投影不返回 description（详情才返回）；fake server 同步该合同。
  // 测试宿主是单用户（human id=1），默认「我的任务」用客户端 mine 筛选，
  // 列表任务补上归属字段使其在默认视图可见。
  const rows = filtered.map((task) => {
    const row = { ...task }
    delete row.description
    if (
      row.createdByUserId === undefined &&
      row.ownerUserId === undefined &&
      row.watching === undefined
    ) {
      row.createdByUserId = 1
    }
    return row
  })
  return { items: rows, nextCursor: null, hasMore: false, total: rows.length }
}

function enableTaskSessionFixtures() {
  taskSession = true
  computers = [
    {
      id: 1,
      name: 'Alpha',
      ownerUserId: 1,
      ownerDisplayName: 'Human Tester',
      reachability: 'online',
      lastSeenAt: 1,
      daemonInstalledBuildId: FAKE_BUILD_ID,
      deletedAt: null,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      name: 'Beta',
      ownerUserId: 1,
      ownerDisplayName: 'Human Tester',
      reachability: 'online',
      lastSeenAt: 1,
      daemonInstalledBuildId: FAKE_BUILD_ID,
      deletedAt: null,
      createdAt: 1,
      updatedAt: 1,
    },
  ]
  agents = [
    {
      id: 11,
      computerId: 1,
      name: 'Agent A',
      runtimeType: 'claude',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 12,
      computerId: 2,
      name: 'Agent B',
      runtimeType: 'claude',
      createdAt: 1,
      updatedAt: 1,
    },
  ]
  repos = [
    {
      id: 21,
      name: 'Git Repo',
      repoType: 'git',
      computerId: null,
      gitUrl: 'git@example/repo.git',
      branch: 'main',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 22,
      name: 'Local Repo',
      repoType: 'local_path',
      computerId: 1,
      localPath: '/srv/repo',
      createdAt: 1,
      updatedAt: 1,
    },
  ]
}

function taskEventPage(items, params) {
  const afterEventId = params.afterEventId ?? 0
  const throughEventId = params.throughEventId ?? Number.POSITIVE_INFINITY
  const limit = params.limit ?? items.length
  const matching = items.filter((event) => event.id > afterEventId && event.id <= throughEventId)
  const pageItems = matching.slice(0, limit)
  return {
    items: pageItems,
    nextAfterEventId: pageItems.at(-1)?.id ?? afterEventId,
    hasMore: matching.length > pageItems.length,
  }
}

function sessionListPage(items, params) {
  let filtered = items.filter(
    (session) =>
      (params.taskId === undefined || session.taskId === params.taskId) &&
      (!Array.isArray(params.taskIds) || params.taskIds.includes(session.taskId)) &&
      (params.agentId === undefined || session.agentId === params.agentId) &&
      (params.computerId === undefined || session.computerId === params.computerId) &&
      (params.desiredState === undefined || session.desiredState === params.desiredState) &&
      (params.lastStatus === undefined || session.lastStatus === params.lastStatus),
  )
  if (params.latestPerTaskAgent) {
    const latest = new Map()
    for (const session of filtered) {
      const key = `${session.taskId}:${session.agentId}`
      const current = latest.get(key)
      if (
        !current ||
        session.createdAt > current.createdAt ||
        (session.createdAt === current.createdAt && session.id > current.id)
      )
        latest.set(key, session)
    }
    filtered = [...latest.values()]
  }
  return { items: filtered, nextCursor: null, hasMore: false, total: filtered.length }
}

const server = http
  .createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'authorization,content-type,x-request-id',
      })
      return res.end()
    }

    const params = await readBody(req)
    const requestUrl = new URL(req.url, `http://${req.headers.host || `${host}:${port}`}`)
    requests.push({ method: req.method, path: req.url, body: params, headers: req.headers })

    if (req.url === '/__test/reset') {
      offline = false
      ownership = false
      computer = null
      computers = []
      agents = []
      repos = []
      taskSession = false
      taskSearch = false
      searchManagement = false
      searchManagementState = 'normal'
      searchManagementAvailable = null
      searchManagementActiveIndex = null
      searchManagementConfigError = null
      searchRebuildFailed = false
      searchRebuildSucceeded = false
      searchRebuildNoProgress = false
      searchConfig = null
      searchConfigEnv = {}
      sessionVisuals = false
      messageStoreMissing = false
      prComputerVisuals = false
      prMergeUnknown = false
      prMergeDelayMs = 0
      prMergeFail = false
      prSkipComputerSelection = false
      prTwoLinks = false
      prStates = new Map()
      pinnedVisualTaskIds = new Set([81, 82, 85])
      gooseMessages = false
      dshMessages = false
      piMessages = false
      circuitBreakerNotice = false
      codeBuddyAuthenticated = false
      codeBuddyProbeMode = 'ok'
      codeBuddyModelOptionsError = false
      codeBuddyModelsEmpty = false
      codeBuddyModelOptionsThrow = false
      codeBuddyUnavailable = false
      codeBuddyManyModels = false
      providerFixture = false
      const codeBuddyItem = runtimeInfo.items.find((entry) => entry.type === 'codebuddy')
      if (codeBuddyItem) {
        codeBuddyItem.availability = 'available'
        codeBuddyItem.unavailableReason = undefined
      }
      taskEventVersion = 1
      daemonUpgrade = null
      crossTaskComment = false
      humanInitialized = true
      rejectNextAuthenticated = false
      humanUsers = [
        {
          id: 1,
          account: 'human@example.test',
          displayName: 'Human Tester',
          status: 'active',
          isSuperAdmin: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ]
      accountActions = [
        {
          id: 1,
          actionType: 'invite',
          status: 'pending',
          account: 'invitee@example.test',
          userId: null,
          expiresAt: Date.now() + 604_800_000,
          consumedAt: null,
          revokedAt: null,
          createdByUserId: 1,
          createdAt: 1,
        },
      ]
      nextActionId = 2
      validHumanSessions = new Set(['fake-session'])
      nextHumanSessionId = 1
      nextFileAccessId = 1
      fileAccessRefs = new Map()
      for (const sockets of wsSocketsByToken.values()) {
        for (const socket of sockets) socket.close(1008, 'Session reset')
      }
      wsSocketsByToken = new Map()
      requests.length = 0
      wsConnections = 0
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/human-auth') {
      humanInitialized = params.initialized !== false
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/reject-next-authenticated') {
      rejectNextAuthenticated = true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/claude-credential') {
      const item = runtimeInfo.items.find((entry) => entry.type === 'claude')
      if (item) {
        item.credential = {
          state: 'configured',
          origin: 'config',
          modelId: 'claude-sonnet-4-5',
          modelApi: 'anthropic.messages',
          baseUrl: 'https://api.anthropic.com',
          canFetchKey: true,
        }
      }
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/codebuddy-unavailable') {
      codeBuddyUnavailable = params.unavailable !== false
      const item = runtimeInfo.items.find((entry) => entry.type === 'codebuddy')
      if (item) {
        item.availability = codeBuddyUnavailable ? 'unavailable' : 'available'
        item.unavailableReason = codeBuddyUnavailable ? '未安装' : undefined
      }
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/codebuddy-model-options-error') {
      codeBuddyModelOptionsError = params.error === true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/provider-fixture') {
      providerFixture = params.enabled === true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/codebuddy-model-options-throw') {
      codeBuddyModelOptionsThrow = params.throw === true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/codebuddy-many-models') {
      codeBuddyManyModels = params.many === true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/codebuddy-models-empty') {
      codeBuddyModelsEmpty = params.empty === true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/codebuddy-probe') {
      codeBuddyProbeMode = String(params.mode ?? 'ok')
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/codebuddy-auth-mode') {
      codeBuddyAuthenticated = params.authenticated === true
      codeBuddyAuthMode = String(params.mode ?? 'succeeded')
      codeBuddyLinkTtlMs = Number(params.linkTtlMs ?? 60_000)
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/ownership') {
      ownership = true
      computers = [
        {
          id: 1,
          name: 'Alpha',
          ownerUserId: 1,
          ownerDisplayName: 'Human Tester',
          reachability: 'online',
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 2,
          name: 'Beta Offline',
          ownerUserId: 1,
          ownerDisplayName: 'Human Tester',
          reachability: 'offline',
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 3,
          name: 'Retired',
          ownerUserId: 1,
          ownerDisplayName: 'Human Tester',
          reachability: 'offline',
          lastSeenAt: 1,
          deletedAt: 2,
          createdAt: 1,
          updatedAt: 2,
        },
      ]
      agents = []
      repos = []
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/task-session') {
      enableTaskSessionFixtures()
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/cross-task-comment') {
      enableTaskSessionFixtures()
      crossTaskComment = true
      taskEventVersion = 4
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/task-search') {
      taskSearch = true
      agents = [
        {
          id: 61,
          computerId: 1,
          name: 'Search Agent',
          runtimeType: 'claude',
          createdAt: 1,
          updatedAt: 1,
        },
      ]
      repos = [
        {
          id: 71,
          name: 'BeeCodeAI',
          repoType: 'git',
          computerId: null,
          gitUrl: 'git@example/search.git',
          branch: 'main',
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 72,
          name: 'Docs',
          repoType: 'git',
          computerId: null,
          gitUrl: 'git@example/docs.git',
          branch: 'main',
          createdAt: 1,
          updatedAt: 1,
        },
      ]
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/search-management') {
      searchManagement = true
      searchManagementState = String(params.state ?? 'normal')
      searchManagementAvailable = params.available === undefined ? null : Boolean(params.available)
      searchManagementActiveIndex =
        params.activeIndex === undefined ? null : Boolean(params.activeIndex)
      searchManagementConfigError =
        params.configError === undefined ? null : String(params.configError)
      searchRebuildFailed = Boolean(params.rebuildFailed)
      searchRebuildSucceeded = Boolean(params.rebuildSucceeded)
      searchRebuildNoProgress = Boolean(params.rebuildNoProgress)
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/server-config') {
      searchManagement = true
      searchConfig = {
        ...(params.url === undefined ? {} : { url: String(params.url) }),
        ...(params.apiKey === undefined ? {} : { apiKey: String(params.apiKey) }),
        ...(params.indexName === undefined ? {} : { indexName: String(params.indexName) }),
      }
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/server-config-env') {
      searchManagement = true
      searchConfigEnv = {
        ...(params.url === undefined ? {} : { url: String(params.url) }),
        ...(params.apiKey === undefined ? {} : { apiKey: String(params.apiKey) }),
        ...(params.indexName === undefined ? {} : { indexName: String(params.indexName) }),
      }
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/goose-messages') {
      gooseMessages = true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/dsh-messages') {
      dshMessages = true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/pi-messages') {
      piMessages = true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/circuit-breaker-notice') {
      // 复用 goose 事件流，只把终态替换成资源熔断 notice（Task 43445 界面验收）
      gooseMessages = true
      circuitBreakerNotice = true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/message-store-missing') {
      messageStoreMissing = true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/session-visuals') {
      sessionVisuals = true
      computers = [
        {
          id: 1,
          name: 'Online Computer',
          ownerUserId: 1,
          ownerDisplayName: 'Human Tester',
          reachability: 'online',
          lastSeenAt: Date.now(),
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 2,
          name: 'Offline Computer',
          ownerUserId: 1,
          ownerDisplayName: 'Human Tester',
          reachability: 'offline',
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ]
      agents = visualSessions.map((session, index) => ({
        id: session.agentId,
        computerId: session.computerId,
        name:
          index === 0
            ? '超长中英文混合 Agent Alpha Engineering Assistant'
            : `Visual Agent ${index + 1}`,
        providerId: null,
        builtinModel: '',
        modelId: null,
        modelApi: null,
        reasoningEffort: null,
        toolsMode: null,
        description: '',
        runtimeType: 'claude',
        order: index + 1,
        createdAt: 1,
        updatedAt: 1,
      }))
      repos = [
        {
          id: 91,
          name: '超长代码库名称示例',
          repoType: 'git',
          computerId: null,
          gitUrl: 'git@example/visual.git',
          branch: 'feature/session-state-visual-layout',
          createdAt: 1,
          updatedAt: 1,
        },
      ]
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/pr-computer-visuals') {
      prComputerVisuals = true
      prMergeUnknown = params.mergeUnknown === true
      prMergeDelayMs = Number(params.mergeDelayMs ?? 0)
      prMergeFail = params.mergeFail === true
      prSkipComputerSelection = params.skipComputerSelection === true
      prTwoLinks = params.twoLinks === true
      prStates = new Map()
      computers = []
      agents = [
        {
          id: 151,
          computerId: 92,
          name: 'PR Visual Agent',
          runtimeType: 'claude',
          createdAt: 1,
          updatedAt: 1,
        },
      ]
      repos = [
        {
          id: 95,
          name: 'PR Computer Visual Repo',
          repoType: 'git',
          computerId: null,
          gitUrl: 'https://github.com/acme/app.git',
          branch: 'main',
          createdAt: 1,
          updatedAt: 1,
        },
      ]
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/advance-task') {
      taskEventVersion = 2
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/computer-online') {
      // 显式「安装完成 / 上线」：置安装记录 + 可达性；用于创建流程的后续步骤
      const id = Number(params.id ?? computer?.id ?? computers[0]?.id ?? 1)
      const patch = {
        reachability: 'online',
        lastSeenAt: Date.now(),
        daemonInstalledBuildId: FAKE_BUILD_ID,
      }
      if (computer && computer.id === id) computer = { ...computer, ...patch }
      computers = computers.map((item) => (item.id === id ? { ...item, ...patch } : item))
      offline = false
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/offline') {
      // 只置离线：保留安装记录，已安装电脑应显示「离线」而不是「未安装」
      offline = true
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/daemon-upgrade') {
      const installed = params.installedBuildId ?? '20260816051456-aaaaaaaaaaaa'
      const latest = params.latestBuildId ?? '20260816051457-bbbbbbbbbbbb'
      daemonUpgrade = {
        installed,
        latest,
        state: 'idle',
        result: params.result === 'failed' ? 'failed' : 'done',
      }
      if (computer)
        computer = {
          ...computer,
          daemonInstalledBuildId: installed,
          daemonLatestBuildId: latest,
          daemonSyncStatus: null,
          reachability: 'online',
          lastSeenAt: Date.now(),
        }
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/daemon-upgrade-complete') {
      if (daemonUpgrade?.state === 'installing') daemonUpgrade.state = daemonUpgrade.result
      // 与真实 Server 的 daemon/desktop/sync 一致：升级完成后回写已安装 build
      if (daemonUpgrade?.state === 'done' && computer)
        computer = { ...computer, daemonInstalledBuildId: daemonUpgrade.latest }
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/pr-merge-state') {
      const url = String(params.url)
      const state = String(params.state ?? 'merged')
      if (state === 'open') prStates.delete(url)
      else prStates.set(url, state)
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/reset-requests') {
      requests.length = 0
      return send(res, 200, { ok: true })
    }
    if (req.url === '/__test/requests') return send(res, 200, requests)
    if (req.url === '/__test/ws') return send(res, 200, { connections: wsConnections })
    const accessToken = requestUrl.searchParams.get('accessToken')
    if (req.method === 'GET' && accessToken) {
      const access = fileAccessRefs.get(accessToken)
      if (
        !access ||
        !validHumanSessions.has(access.sessionToken) ||
        canonicalFilePath(access.ref) !== requestUrl.pathname
      ) {
        return send(res, 401, { code: 'Unauthorized', message: 'File access denied' })
      }
      const payload = fileAccessPayload(access.ref)
      if (!payload)
        return send(res, 404, { code: 'WorkfileUnavailable', message: 'Workfile is unavailable' })
      return sendBinary(res, payload.mediaType, payload.body)
    }
    if (req.method === 'GET' && requestUrl.pathname.startsWith('/api/')) {
      return send(res, 401, { code: 'Unauthorized', message: 'Canonical files are not readable' })
    }
    if (req.method !== 'POST') {
      return send(res, 405, { code: 'MethodNotAllowed', message: 'POST only' })
    }
    const publicRpcPaths = new Set([
      '/api/server/health',
      '/api/auth/bootstrap',
      '/api/auth/login',
      '/api/auth/completeInvite',
      '/api/auth/completePasswordReset',
      '/api/auth/logout',
    ])
    const authorization = req.headers.authorization
    const bearerToken = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined
    if (!publicRpcPaths.has(requestUrl.pathname) && !validHumanSessions.has(bearerToken)) {
      return send(res, 401, { code: 'Unauthorized', message: 'Authentication required' })
    }
    if (req.url === '/api/server/health') {
      return send(res, 200, {
        service: 'beecodeai-server',
        ready: true,
        initialized: humanInitialized,
        giteaEnabled: true,
        search: { state: 'normal', pendingDocuments: 0, oldestPendingAt: null },
      })
    }
    if (req.url === '/api/file/createAccessUrl') {
      const ref = String(params.ref)
      if (
        !/^mention:\/\/(workfile\/\d+\/\d+\.[A-Za-z0-9]+|attachment\/\d+\.[A-Za-z0-9]+)$/u.test(ref)
      )
        return send(res, 400, { code: 'ValidationError', message: 'Unsupported file ref' })
      const path = canonicalFilePath(ref)
      const accessToken = `fake-file-access-${nextFileAccessId++}`
      fileAccessRefs.set(accessToken, { ref, sessionToken: bearerToken })
      return send(res, 200, {
        accessPath: `${path}?accessToken=${encodeURIComponent(accessToken)}`,
      })
    }
    if (req.url === '/api/file/getMetadata') {
      const payload = fileAccessPayload(String(params.ref))
      if (!payload) return send(res, 404, { code: 'ObjectNotFound', message: '附件不存在' })
      return send(res, 200, {
        mediaType: payload.mediaType,
        sizeBytes: payload.body.length,
        filename: payload.filename,
      })
    }
    if (req.url === '/api/auth/bootstrap') {
      if (humanInitialized)
        return send(res, 409, {
          code: 'SystemAlreadyInitialized',
          message: 'System is already initialized',
        })
      if (params.bootstrapCode !== 'Boot1234')
        return send(res, 401, { code: 'BootstrapCodeInvalid', message: 'Invalid Bootstrap Code' })
      humanInitialized = true
      const user = {
        id: 1,
        account: 'admin',
        displayName: '管理员',
        status: 'active',
        isSuperAdmin: true,
        createdAt: 1,
        updatedAt: 1,
      }
      humanUsers = [user]
      validHumanSessions.add('bootstrap-session')
      return send(res, 200, {
        token: 'bootstrap-session',
        user,
        authSession: { id: 1, createdAt: 1 },
      })
    }
    if (req.url === '/api/auth/login') {
      const user = humanUsers.find(
        (item) => item.account === String(params.account).trim().toLowerCase(),
      )
      if (!user) return send(res, 404, { code: 'AccountNotFound', message: 'Account not found' })
      if (params.password !== 'password123')
        return send(res, 401, { code: 'PasswordIncorrect', message: 'Password incorrect' })
      const token = `login-session-${nextHumanSessionId++}`
      validHumanSessions.add(token)
      return send(res, 200, {
        token,
        user,
        authSession: { id: Date.now(), createdAt: Date.now() },
      })
    }
    if (req.url === '/api/auth/completeInvite') {
      if (params.inviteCode !== 'INVITE123456')
        return send(res, 400, { code: 'ActionCodeInvalid', message: 'Invalid invite code' })
      const user = {
        id: humanUsers.length + 1,
        account: String(params.account).trim().toLowerCase(),
        displayName: String(params.displayName).trim(),
        status: 'active',
        isSuperAdmin: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      humanUsers.push(user)
      validHumanSessions.add('invite-session')
      return send(res, 200, {
        token: 'invite-session',
        user,
        authSession: { id: 2, createdAt: Date.now() },
      })
    }
    if (req.url === '/api/auth/completePasswordReset') {
      if (params.resetCode !== 'RESET1234567')
        return send(res, 400, { code: 'ActionCodeInvalid', message: 'Invalid reset code' })
      const user = humanUsers[0]
      validHumanSessions.add('reset-session')
      return send(res, 200, {
        token: 'reset-session',
        user,
        authSession: { id: 3, createdAt: Date.now() },
      })
    }
    if (req.url === '/api/auth/me') {
      return send(res, 200, {
        user: humanUsers[0],
        authSession: { id: 1, createdAt: 1 },
      })
    }
    if (req.url === '/api/auth/logout') {
      if (bearerToken) {
        validHumanSessions.delete(bearerToken)
        for (const socket of wsSocketsByToken.get(bearerToken) ?? []) {
          socket.close(1008, 'Session revoked')
        }
        wsSocketsByToken.delete(bearerToken)
      }
      return send(res, 200, { success: true })
    }
    if (rejectNextAuthenticated && req.headers.authorization) {
      rejectNextAuthenticated = false
      return send(res, 401, { code: 'Unauthorized', message: 'Session revoked' })
    }
    if (req.url === '/api/user/list') return send(res, 200, { items: humanUsers })
    if (req.url === '/api/user/listAccountActions')
      return send(res, 200, { items: accountActions, nextCursor: null })
    if (req.url === '/api/user/revokeAccountAction') {
      const action = accountActions.find((item) => item.id === params.id)
      if (action) {
        action.status = 'revoked'
        action.revokedAt = Date.now()
      }
      return send(res, 200, { revoked: true })
    }
    if (req.url === '/api/user/createInvite') {
      const actionId = nextActionId++
      accountActions.unshift({
        id: actionId,
        actionType: 'invite',
        status: 'pending',
        account: String(params.account).trim().toLowerCase(),
        userId: null,
        expiresAt: Date.now() + 604_800_000,
        consumedAt: null,
        revokedAt: null,
        createdByUserId: 1,
        createdAt: Date.now(),
      })
      return send(res, 200, {
        actionId,
        inviteCode: 'INVITE123456',
        inviteUrl: `http://${req.headers.host}/#/invite?code=INVITE123456`,
        expiresAt: Date.now() + 604_800_000,
      })
    }
    if (req.url === '/api/user/createPasswordReset') {
      const actionId = nextActionId++
      return send(res, 200, {
        actionId,
        resetCode: 'RESET1234567',
        resetUrl: `http://${req.headers.host}/#/password-reset?code=RESET1234567`,
        expiresAt: Date.now() + 604_800_000,
      })
    }
    if (req.url === '/api/user/revokeSessions') return send(res, 200, { revokedCount: 1 })
    if (req.url === '/api/user/disable') {
      const user = humanUsers.find((item) => item.id === params.id)
      if (!user) return send(res, 404, { code: 'AccountNotFound', message: 'Account not found' })
      user.status = params.disabled ? 'disabled' : 'active'
      return send(res, 200, user)
    }
    if (req.url === '/api/team/list')
      return send(res, 200, {
        items: [
          {
            id: 1,
            name: '验收团队',
            description: 'fake server team',
            ownerUserId: 1,
            createdAt: 1,
            updatedAt: 1,
            repoCount: 1,
            openTaskCount: 1,
          },
        ],
      })
    if (req.url === '/api/memory/list') {
      if (!acceptance) return send(res, 200, { items: [] })
      return send(res, 200, {
        items: [
          {
            id: 1,
            kind: 'quote',
            status: 'verified',
            parentId: null,
            scope: 'team',
            content: '中心 Memory 验收数据',
            reinforceCount: 0,
            createdAt: 1,
            sourceTaskId: 601,
            sourceTaskTitle: 'BPR 5 Repo',
            deletedAt: null,
          },
        ],
      })
    }
    if (acceptance && req.url === '/api/usage/generate') {
      if (params.computerId !== 901) {
        return send(res, 400, { code: 'InvalidComputer', message: 'Expected Computer 901' })
      }
      return send(res, 200, {
        generatedAt: Date.now(),
        durationMs: 10,
        since: '2026-08-07',
        until: '2026-08-13',
        timezone: 'Asia/Shanghai',
        ccusageVersion: 'acceptance',
        sources: [],
        taskUsage: [
          {
            taskId: 601,
            taskTitle: 'BPR 5 APK 验收',
            agentId: 801,
            agentDisplayName: 'BPR 5 Agent',
            runtimeType: 'claude',
            sessionCount: 1,
            inputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: 120,
            cacheHitRate: 0,
          },
        ],
        attribution: {
          matchedSessions: 1,
          totalSessions: 1,
          matchedTokens: 120,
          totalSessionTokens: 120,
          sessionTokenCoverage: 1,
        },
      })
    }
    if (req.url === '/api/computer/skillList' && skillVisuals)
      return send(res, 200, {
        items: Array.from({ length: 18 }, (_, i) => ({
          name: `skill-${String(i + 1).padStart(2, '0')}`,
          description: `滚动验收用技能 ${i + 1}：验证列表可滚动到底且末卡完整可见。`,
        })),
      })
    if (req.url === '/api/computer/skillRead' && skillVisuals)
      return sendBinary(
        res,
        'text/markdown',
        Buffer.from(
          [
            '---',
            `name: ${String(params.skillName)}`,
            'description: 这是用于验证 description 与 Markdown 正文共享滚动区域的说明文字，滚动后不应继续固定在页面顶部。',
            '---',
            `# ${String(params.skillName)}`,
            '',
            ...Array.from(
              { length: 24 },
              (_, index) => `## 正文段落 ${index + 1}\n\n滚动验收正文内容 ${index + 1}。`,
            ),
            '',
          ].join('\n'),
          'utf8',
        ),
      )
    if (req.url === '/api/computer/list')
      return send(res, 200, {
        items: (computers.length ? computers : computer ? [computer] : []).map(withDaemonFields),
      })
    if (req.url === '/api/computer/create') {
      // 新建电脑默认「未安装」：还没装 daemon，不可能在线
      computer = withDaemonFields({
        id: 1,
        name: params.name,
        ownerUserId: 1,
        ownerDisplayName: 'Human Tester',
        reachability: 'unknown',
        lastSeenAt: null,
        deletedAt: null,
        createdAt: 1,
        updatedAt: 1,
      })
      return send(res, 200, { computerId: 1 })
    }
    if (req.url === '/api/computer/installConfig') {
      const id = String(params.id ?? 1)
      const base = `http://${req.headers.host || `${host}:${port}`}`
      const enrollmentCode = 'EnrollCode01'
      const buildId = '20260816051456-6a335a4155d9'
      const daemonInstallConfig = `beecodeai_${Buffer.from(
        JSON.stringify({ serverUrl: base, computerId: Number(id), enrollmentCode }),
      ).toString('base64url')}`
      return send(res, 200, {
        computerId: Number(id),
        expiresAt: Date.now() + 86_400_000,
        buildId,
        installOptions: [
          {
            serverUrl: base,
            daemonInstallConfig,
            installCommand: {
              posix: `curl -fsSL '${base}/install.sh' -o /tmp/beecodeai.sh && bash /tmp/beecodeai.sh --config '${daemonInstallConfig}'`,
              windows: `iwr '${base}/install.ps1' -OutFile $env:TEMP\\beecodeai-install.ps1 -UseBasicParsing; if ($?) { powershell -NoProfile -ExecutionPolicy Bypass -File $env:TEMP\\beecodeai-install.ps1 -Config '${daemonInstallConfig}' } else { throw '下载安装脚本失败' }`,
            },
          },
        ],
      })
    }
    if (req.url === '/api/computer/get') {
      return computer
        ? send(res, 200, withDaemonFields(computer))
        : send(res, 404, { code: 'ComputerNotFound', message: 'not found' })
    }
    if (req.url === '/api/computer/rename') {
      computer = withDaemonFields({ ...computer, name: params.name, updatedAt: 2 })
      return send(res, 200, computer)
    }
    if (req.url === '/api/computer/delete') {
      computer = { ...computer, deletedAt: Date.now() }
      agents = agents.filter((agent) => agent.computerId !== params.id)
      return send(res, 200, { deleted: true })
    }

    if (searchManagement && req.url === '/api/search/status') {
      const rebuilding = searchManagementState === 'rebuilding'
      const failed = searchRebuildFailed
      const succeeded = searchRebuildSucceeded
      const available = searchManagementAvailable ?? searchManagementState !== 'unavailable'
      const activeIndex = searchManagementActiveIndex ?? searchManagementState !== 'unavailable'
      return send(res, 200, {
        state: searchManagementState,
        meilisearch: {
          available,
          version: available ? '1.53.1' : null,
          activeIndex,
          documentCount: activeIndex ? 64_382 : 0,
          indexName: searchConfig?.indexName ?? 'tasks',
          configError: searchManagementConfigError,
        },
        outbox: {
          pendingDocuments: searchManagementState === 'degraded' ? 27 : rebuilding ? 12 : 0,
          oldestPendingAt:
            searchManagementState === 'degraded'
              ? Date.now() - 120_000
              : rebuilding
                ? Date.now() - 15_000
                : null,
          failedDocuments: searchManagementState === 'degraded' ? 2 : 0,
          lastError: searchManagementState === 'degraded' ? 'document_too_large' : null,
        },
        rebuild:
          rebuilding || failed || succeeded
            ? {
                id: 7,
                status: failed ? 'failed' : succeeded ? 'succeeded' : 'running',
                phase: failed ? 'bulk' : succeeded ? 'switch' : 'bulk',
                totalTasks: 1_838,
                processedTasks: failed ? 614 : succeeded ? 1_838 : 920,
                indexedDocuments: failed ? 8_104 : succeeded ? 64_382 : 31_422,
                createdAt: Date.now() - 60_000,
                updatedAt: Date.now() - 1_000,
                startedAt: Date.now() - 55_000,
                finishedAt: failed || succeeded ? Date.now() - 5_000 : null,
                lastError: failed ? 'batch_rejected' : null,
              }
            : null,
        rebuildProgress:
          rebuilding && !searchRebuildNoProgress
            ? {
                completedDocuments: 48_000,
                totalDocuments: 64_382,
                percentage: 75,
                step: '写入文档',
              }
            : null,
      })
    }
    if (searchManagement && req.url === '/api/search/rebuild') {
      searchManagementState = 'rebuilding'
      searchRebuildFailed = false
      return send(res, 200, {
        id: 8,
        status: 'queued',
        phase: null,
        totalTasks: 0,
        processedTasks: 0,
        indexedDocuments: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        startedAt: null,
        finishedAt: null,
        lastError: null,
      })
    }
    if (searchManagement && req.url === '/api/serverConfig/list') {
      const config = searchConfig ?? {}
      const env = searchConfigEnv ?? {}
      const entry = (key, label, kind, fallback) => {
        const field = serverConfigFields[key]
        if (config[field] !== undefined) {
          return {
            key,
            label,
            kind,
            source: 'database',
            value: config[field],
            inheritedValue: env[field] ?? fallback,
          }
        }
        if (env[field] !== undefined) {
          return {
            key,
            label,
            kind,
            source: 'environment',
            value: env[field],
            inheritedValue: env[field],
          }
        }
        return { key, label, kind, source: 'default', value: fallback, inheritedValue: fallback }
      }
      return send(res, 200, {
        issuer: 'https://center.example.test',
        items: [
          entry('BEECODEAI_SERVER_MEILISEARCH_URL', '服务地址', 'plain', ''),
          entry('BEECODEAI_SERVER_MEILISEARCH_API_KEY', '访问密钥', 'secret', ''),
          entry('BEECODEAI_SERVER_MEILISEARCH_INDEX', '索引名称', 'plain', 'tasks'),
        ],
      })
    }
    if (searchManagement && req.url === '/api/serverConfig/update') {
      searchConfig = { ...(searchConfig ?? {}) }
      const entries = Array.isArray(params.entries) ? params.entries : []
      return send(res, 200, {
        items: entries.map((entry) => {
          const field = serverConfigFields[entry.key]
          if (field === undefined) return { key: entry.key, cleared: false }
          if (entry.clear === true) {
            const had = searchConfig[field] !== undefined
            delete searchConfig[field]
            return { key: entry.key, cleared: had }
          }
          searchConfig[field] = String(entry.value)
          return { key: entry.key, updatedAt: Date.now() }
        }),
      })
    }

    if (acceptance && req.url === '/api/task/list') {
      return send(
        res,
        200,
        taskListPage(
          [
            {
              id: 601,
              repoId: 701,
              title: 'BPR 5 APK 验收',
              description: '[acceptance.txt](mention://attachment/1.txt)',
              status: 'open',
              agentIds: [801],
              pausedAgentIds: [],
              executorAgentId: 801,
              reviewerAgentId: null,
              workflowStage: 'developing',
              privilegedMode: false,
              lastEventId: 1,
              createdAt: 1,
              updatedAt: 1,
              closedAt: null,
            },
          ],
          params,
        ),
      )
    }
    if (taskSearch && req.url === '/api/task/list') {
      return send(
        res,
        200,
        taskListPage(
          Array.from({ length: 11 }, (_, index) => ({
            id: 7101 + index,
            repoId: index === 10 ? 72 : 71,
            title: `搜索结果任务 ${index + 1}`,
            status: 'open',
            agentIds: [61],
            pausedAgentIds: [],
            executorAgentId: 61,
            reviewerAgentId: null,
            workflowStage: 'developing',
            privilegedMode: false,
            lastEventId: 8020 + index,
            createdAt: 1,
            updatedAt: 1_700_000_000_000 + index,
            closedAt: null,
          })),
          params,
        ),
      )
    }
    if (sessionVisuals && req.url === '/api/task/list') {
      return send(
        res,
        200,
        taskListPage(
          [
            visualTask(),
            recurringWaitingTask(),
            recurringRunningTask(),
            regularNoAgentTask(),
            regularClosedTask(),
            pausedAgentTask(),
          ],
          params,
        ),
      )
    }
    if (prComputerVisuals && req.url === '/api/task/list') {
      return send(res, 200, taskListPage([prComputerVisualTask()], params))
    }
    if (taskSession && req.url === '/api/task/list') {
      return send(
        res,
        200,
        taskListPage(
          [31, 32].map((id) => ({
            id,
            repoId: id === 31 ? 21 : 22,
            title: id === 31 ? 'Git Task' : 'Local Task',
            status: 'open',
            agentIds: [11],
            pausedAgentIds: [],
            executorAgentId: 11,
            reviewerAgentId: null,
            workflowStage: 'developing',
            privilegedMode: false,
            lastEventId: taskEventVersion,
            createdAt: 1,
            updatedAt: taskEventVersion,
            closedAt: null,
          })),
          params,
        ),
      )
    }
    if (req.url === '/api/task/list') return send(res, 200, taskListPage([], params))
    // 评论写入只验证草稿清理，不产生 canonical 事件（空响应是客户端的 no-op 合同）。
    if (req.url === '/api/comment/create') return send(res, 200, {})
    if (taskSearch && req.url === '/api/task/search') {
      const allowedRepoIds = Array.isArray(params.repoIds) ? params.repoIds : [71, 72]
      const page =
        params.offset === 10 || (allowedRepoIds.length === 1 && allowedRepoIds[0] === 72)
          ? [10]
          : Array.from({ length: 10 }, (_, index) => index)
      const items = page
        .filter((index) => allowedRepoIds.includes(index === 10 ? 72 : 71))
        .map((index) => ({
          task: {
            id: 7101 + index,
            title: `搜索结果任务 ${index + 1}`,
            repoId: index === 10 ? 72 : 71,
            repoName: index === 10 ? 'Docs' : 'BeeCodeAI',
            status: 'open',
            updatedAt: 1_700_000_000_000 + index,
          },
          match: {
            parts: [
              { text: '包含 ', highlighted: false },
              { text: String(params.query), highlighted: true },
              { text: ' 的事件正文', highlighted: false },
            ],
          },
          // 命中在事件正文：点卡片要把任务对话页定位到那条事件。
          matchTarget: { kind: 'event', eventId: 8000 + index },
        }))
      return send(res, 200, {
        items,
        nextOffset: params.offset === 10 || allowedRepoIds.length === 1 ? null : 10,
      })
    }
    if (taskSearch && req.url === '/api/task/get') {
      const index = Number(params.id) - 7101
      return send(res, 200, {
        id: Number(params.id),
        repoId: index === 10 ? 72 : 71,
        createdByUserId: 1,
        title: `搜索结果任务 ${index + 1}`,
        status: 'open',
        agentIds: [61],
        pausedAgentIds: [],
        executorAgentId: 61,
        reviewerAgentId: null,
        workflowStage: 'developing',
        privilegedMode: false,
        lastEventId: 8020 + index,
        createdAt: 1,
        updatedAt: 1_700_000_000_000 + index,
        closedAt: null,
      })
    }
    if (taskSearch && req.url === '/api/task/getEvents') {
      const target = 8000 + Number(params.taskId) - 7101
      const events = Array.from({ length: 41 }, (_, index) => ({
        id: target + index - 20,
        taskId: params.taskId,
        type: 'comment',
        authorId: 61,
        authorType: 'agent',
        authorTaskId: params.taskId,
        createdAt: 1_700_000_000_000 + index,
        // 命中的过程消息展开后，行高超过整份列表的初始估高。
        content:
          index === 20 ? '包含中文的事件正文' + '\n\n后续段落'.repeat(160) : `普通评论 ${index}`,
      }))
      return send(res, 200, taskEventPage(events, params))
    }
    if (acceptance && req.url === '/api/task/get' && params.id === 601) {
      return send(res, 200, {
        id: 601,
        repoId: 701,
        createdByUserId: 1,
        title: 'BPR 5 APK 验收',
        description: '[acceptance.txt](mention://attachment/1.txt)',
        status: 'open',
        agentIds: [801],
        pausedAgentIds: [],
        executorAgentId: 801,
        reviewerAgentId: null,
        workflowStage: 'developing',
        privilegedMode: false,
        lastEventId: 1,
        createdAt: 1,
        updatedAt: 1,
        closedAt: null,
      })
    }
    if (sessionVisuals && req.url === '/api/task/get') {
      const task =
        params.id === 82
          ? recurringWaitingTask()
          : params.id === 83
            ? recurringRunningTask()
            : params.id === 84
              ? regularNoAgentTask()
              : params.id === 85
                ? regularClosedTask()
                : visualTask()
      return send(res, 200, task)
    }
    if (prComputerVisuals && req.url === '/api/task/get')
      return send(res, 200, prComputerVisualTask())
    if (taskSession && req.url === '/api/task/get') {
      const local = params.id === 32
      return send(res, 200, {
        id: params.id,
        repoId: local ? 22 : 21,
        createdByUserId: 1,
        title: local ? 'Local Task' : 'Git Task',
        status: 'open',
        agentIds: [11],
        pausedAgentIds: [],
        executorAgentId: 11,
        reviewerAgentId: null,
        workflowStage: 'developing',
        privilegedMode: false,
        lastEventId: taskEventVersion,
        createdAt: 1,
        updatedAt: taskEventVersion,
        closedAt: null,
      })
    }
    if (taskSession && req.url === '/api/task/getEvents') {
      const events = [
        {
          id: 1,
          taskId: params.taskId,
          type: 'comment',
          authorId: 'boss',
          authorType: 'user',
          createdAt: 1,
          content:
            'central event one\n\n[实时报告](mention://workfile/2/901.md)\n\n![实时截图](mention://workfile/2/902.png)\n\n![已删除截图](mention://workfile/2/903.png)',
        },
        ...(taskEventVersion > 1
          ? [
              {
                id: 2,
                taskId: params.taskId,
                type: 'comment',
                authorId: 'boss',
                authorType: 'user',
                createdAt: 2,
                content: 'central event two',
              },
            ]
          : []),
        ...(crossTaskComment
          ? [
              {
                id: 3,
                taskId: params.taskId,
                type: 'comment',
                authorId: 11,
                authorType: 'agent',
                authorTaskId: params.taskId === 32 ? 31 : 32,
                createdAt: 3,
                content: '跨任务回复内容',
              },
              // 最后一条是本任务 Agent 的消息：跨任务那条因此折成两行，
              // 用来验折叠行的「代码库#编号」来源标签。
              {
                id: 4,
                taskId: params.taskId,
                type: 'comment',
                authorId: 12,
                authorType: 'agent',
                authorTaskId: params.taskId,
                createdAt: 4,
                content: '同任务回复内容',
              },
            ]
          : []),
      ]
      return send(res, 200, taskEventPage(events, params))
    }
    if (sessionVisuals && req.url === '/api/task/getEvents') {
      return send(res, 200, taskEventPage([], params))
    }
    if (prComputerVisuals && req.url === '/api/task/getEvents') {
      const links = [
        {
          href: 'https://github.com/acme/app/pull/42',
          canonicalUrl: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/app',
          number: 42,
          state: 'open',
          lastRefreshedAt: 1,
        },
        ...(prTwoLinks
          ? [
              {
                href: 'https://github.com/acme/app/pull/43',
                canonicalUrl: 'https://github.com/acme/app/pull/43',
                platform: 'github',
                host: 'github.com',
                repositoryPath: 'acme/app',
                number: 43,
                state: 'open',
                lastRefreshedAt: 1,
              },
            ]
          : []),
      ]
      return send(
        res,
        200,
        taskEventPage(
          [
            {
              id: 951,
              taskId: 95,
              type: 'comment',
              authorId: null,
              authorType: 'user',
              createdAt: 1,
              content: links.map((link) => `[PR #${link.number}](${link.href})`).join('\n\n'),
              pullRequestLinks: links,
            },
            {
              id: 952,
              taskId: 95,
              type: 'comment',
              authorId: null,
              authorType: 'user',
              createdAt: 2,
              content: `[合并报告](${prAttachmentRef})`,
            },
          ],
          params,
        ),
      )
    }
    if (sessionVisuals && req.url === '/api/task/setPinned') {
      if (params.pinned) pinnedVisualTaskIds.add(params.id)
      else pinnedVisualTaskIds.delete(params.id)
      const task =
        params.id === 82
          ? recurringWaitingTask()
          : params.id === 83
            ? recurringRunningTask()
            : params.id === 84
              ? regularNoAgentTask()
              : params.id === 85
                ? regularClosedTask()
                : visualTask()
      return send(res, 200, {
        id: task.id,
        title: task.title,
        repoId: task.repoId,
        repoName: task.repoName ?? null,
        ownerUserId: task.ownerUserId ?? null,
        pinnedAt: task.pinnedAt ?? null,
        watching: task.watching === true,
      })
    }
    if (acceptance && req.url === '/api/session/list')
      return send(res, 200, sessionListPage([], params))
    if (sessionVisuals && req.url === '/api/session/list') {
      return send(
        res,
        200,
        sessionListPage(
          params.taskId
            ? params.taskId === 83
              ? [recurringVisualSession]
              : visualSessions
            : [...visualSessions, recurringVisualSession, pausedVisualSession],
          params,
        ),
      )
    }
    if (taskSession && req.url === '/api/session/list')
      return send(
        res,
        200,
        sessionListPage(
          [
            {
              id: 41,
              taskId: 31,
              agentId: 11,
              computerId: 2,
              desiredState: 'active',
              desiredReason: 'task_lifecycle',
              lastStatus: 'failed',
              lastStatusAt: 1000,
              createdAt: 1,
              updatedAt: 2,
              desiredEndedAt: null,
            },
          ],
          params,
        ),
      )
    if (req.url === '/api/session/list') return send(res, 200, sessionListPage([], params))
    if (taskSession && req.url === '/api/session/get')
      return send(res, 200, {
        id: 41,
        taskId: 31,
        agentId: 11,
        computerId: 2,
        desiredState: 'active',
        desiredReason: 'task_lifecycle',
        lastStatus: 'failed',
        lastStatusAt: 1000,
        createdAt: 1,
        updatedAt: 2,
        desiredEndedAt: null,
      })
    if (sessionVisuals && req.url === '/api/session/get') {
      const session = [...visualSessions, recurringVisualSession].find(
        (item) => item.id === params.sessionId,
      )
      return session
        ? send(res, 200, session)
        : send(res, 404, { code: 'SessionNotFound', message: 'not found' })
    }
    if (sessionVisuals && req.url === '/api/session/status') {
      const session = visualSessions.find((item) => item.id === params.sessionId)
      if (!session) return send(res, 404, { code: 'SessionNotFound', message: 'not found' })
      if (
        ['idle', 'turn_running', 'turn_error', 'background_running'].includes(session.lastStatus)
      ) {
        return send(res, 200, {
          sessionId: session.id,
          runtimePresent: true,
          lastStatus: session.lastStatus,
          workdir: '/workspace/session-state-visuals',
        })
      }
      return send(res, 200, {
        sessionId: session.id,
        runtimePresent: false,
        lastStatus: session.lastStatus,
      })
    }
    if (taskSession && req.url === '/api/session/close')
      return send(res, 503, { code: 'OutcomeUnknown', message: 'unknown' })
    if (
      (taskSession || sessionVisuals) &&
      (req.url === '/api/session/gitStatus' ||
        req.url === '/api/session/contextUsage' ||
        req.url === '/api/session/runtimeInfo')
    )
      return send(
        res,
        200,
        req.url.endsWith('gitStatus')
          ? sessionVisuals
            ? {
                status: 'git',
                branch: { kind: 'branch', name: 'feature/session-state-visual-layout' },
                isClean: false,
                changes: [
                  { code: 'M.', path: 'webapp/src/components/chat/session-info-sheet.tsx' },
                  { code: '??', path: 'webapp/tests/e2e/session-runtime-info.spec.ts' },
                  {
                    code: 'R.',
                    oldPath: 'webapp/src/pages/tasks/session-info.tsx',
                    path: 'webapp/src/pages/tasks/session-detail.tsx',
                  },
                ],
              }
            : { status: 'not_git' }
          : req.url.endsWith('runtimeInfo')
            ? sessionVisuals
              ? {
                  runtime: 'claude',
                  context: {
                    status: 'available',
                    value: {
                      contextWindow: 200000,
                      tokensUsed: 32000,
                      tokensLeft: 168000,
                      usagePercent: 16,
                    },
                    source: 'claude.sdk.getContextUsage',
                    observedAt: Date.now(),
                  },
                  model: {
                    status: 'available',
                    value: 'claude-opus-4-1',
                    source: 'claude.sdk.getContextUsage',
                    observedAt: Date.now(),
                  },
                  reasoningEffort: {
                    status: 'unavailable',
                    reason: 'no_data',
                    message: '暂无',
                  },
                }
              : {
                  runtime: 'claude',
                  context: { status: 'unavailable', reason: 'no_data', message: '暂无' },
                  model: { status: 'unavailable', reason: 'no_data', message: '暂无' },
                  reasoningEffort: { status: 'unavailable', reason: 'no_data', message: '暂无' },
                }
            : sessionVisuals
              ? {
                  status: 'available',
                  runtime: 'claude',
                  level: 'full',
                  usage: {
                    contextWindow: 200000,
                    tokensUsed: 32000,
                    tokensLeft: 168000,
                    usagePercent: 16,
                  },
                }
              : {
                  status: 'unavailable',
                  runtime: 'claude',
                  reason: 'no_data',
                  message: '暂无',
                },
      )
    if (req.url === '/api/modelProvider/list') {
      if (!providerFixture) return send(res, 200, { items: [] })
      return send(res, 200, {
        items: [
          {
            id: 301,
            name: '验收自配模型',
            ownerUserId: 1,
            ownerName: 'Human Tester',
            modelApis: ['openai.chat', 'anthropic.messages'],
            models: [{ id: 'gpt-5.1', contextWindow: 200000 }],
            order: null,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      })
    }
    if (req.url === '/api/credential/list') return send(res, 200, { items: [] })
    if (req.url === '/api/agent/list') return send(res, 200, { items: agents })
    if (prComputerVisuals && req.url === '/api/pullRequest/listComputers') {
      return send(res, 200, {
        recentComputerId: null,
        items: [
          {
            computerId: 91,
            name: 'Office PC',
            platform: 'win32',
            reachability: 'offline',
            lastSeenAt: Date.now() - 3_600_000,
            enrolled: true,
            recent: false,
          },
          {
            computerId: 92,
            name: 'Work MacBook',
            platform: 'darwin',
            reachability: 'online',
            lastSeenAt: Date.now(),
            enrolled: true,
            recent: false,
          },
        ],
      })
    }
    if (prComputerVisuals && req.url === '/api/pullRequest/resolveLinks') {
      const content = String(params.content ?? '')
      const items = []
      if (content.includes('https://github.com/acme/app/pull/42'))
        items.push({
          href: 'https://github.com/acme/app/pull/42',
          canonicalUrl: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/app',
          number: 42,
        })
      return send(res, 200, { items })
    }
    if (prComputerVisuals && req.url === '/api/pullRequest/view') {
      if (!prSkipComputerSelection && params.computerId !== 92)
        return send(res, 409, {
          code: 'PullRequestComputerRequired',
          message: 'Select a Computer',
          data: { reason: 'multiple_online' },
        })
      const terminal = prStates.get(params.url)
      return send(res, 200, {
        ...prComputerSnapshot(),
        ...(terminal ? { state: terminal, mergeable: false, mergeState: 'terminal' } : {}),
      })
    }
    if (prComputerVisuals && req.url === '/api/pullRequest/merge') {
      if (prMergeFail)
        return send(res, 400, {
          code: 'PullRequestMergeFailed',
          message: '平台拒绝了本次合并',
          data: {
            platform: 'github',
            reason: 'rejected',
            executionComputer: prExecutionComputer(),
          },
        })
      if (prMergeUnknown)
        return send(res, 504, {
          code: 'OutcomeUnknown',
          message: '合并结果仍待平台确认',
          data: { executionComputer: prExecutionComputer() },
        })
      if (prMergeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, prMergeDelayMs))
      prStates.set(params.url, 'merged')
      return send(res, 200, {
        outcome: 'merged',
        cliSucceeded: true,
        cliFailureReason: null,
        diagnostic: null,
        snapshot: { ...prComputerSnapshot(), state: 'merged', mergeable: false },
        executionComputer: prExecutionComputer(),
      })
    }
    if (req.url === '/api/agent/create') {
      const created = {
        id: 101,
        computerId: params.computerId,
        name: params.name,
        providerId: params.providerId ?? null,
        builtinModel: params.builtinModel ?? '',
        modelId: params.modelId ?? null,
        modelApi: params.modelApi ?? null,
        reasoningEffort: params.reasoningEffort ?? null,
        toolsMode: params.toolsMode ?? null,
        description: params.description ?? '',
        runtimeType: params.runtimeType ?? 'claude',
        order: params.order ?? null,
        createdAt: 3,
        updatedAt: 3,
      }
      agents.push(created)
      return send(res, 200, created)
    }
    if (req.url === '/api/repo/list') return send(res, 200, { items: repos })
    if (req.url === '/api/repo/create') {
      const created = {
        id: 201,
        name: params.name,
        repoType: params.repoType,
        computerId: params.computerId ?? null,
        gitUrl: params.gitUrl ?? null,
        branch: params.branch ?? 'main',
        description: params.description ?? null,
        subdirectory: params.subdirectory ?? null,
        localPath: params.localPath ?? null,
        allowInitScript: params.allowInitScript ?? false,
        initSh: params.initSh ?? null,
        workdirCacheJson: params.workdirCacheJson ?? null,
        credentialIds: params.credentialIds ?? [],
        createdAt: 3,
        updatedAt: 3,
      }
      repos.push(created)
      return send(res, 200, created)
    }
    if (req.url === '/api/computer/status') {
      if (daemonUpgrade) {
        const state = daemonUpgrade.state
        const installed = state === 'done' ? daemonUpgrade.latest : daemonUpgrade.installed
        return send(res, 200, {
          ok: true,
          computerId: params.id,
          online: true,
          instanceId: '11111111-1111-4111-8111-111111111111',
          buildId: installed,
          installedBuildId: installed,
          latestBuildId: daemonUpgrade.latest,
          versions: [daemonUpgrade.latest, daemonUpgrade.installed],
          upToDate: installed === daemonUpgrade.latest,
          platform: 'linux',
          arch: 'x64',
          syncStatus:
            state === 'installing'
              ? 'installing'
              : state === 'failed'
                ? 'failed'
                : state === 'done'
                  ? 'ok'
                  : null,
          lastError: state === 'failed' ? 'artifact missing' : null,
          lastSyncAt: null,
        })
      }
      // 安装态由 findComputer 按 id 解析（持久、与 online 解耦）；online 以安装为门槛
      const target = findComputer(params.id)
      const installedBuildId = target?.daemonInstalledBuildId ?? null
      // 在线看可达性（是否在线），与 installedBuildId 解耦：开发构建可为 null
      const online =
        target?.reachability === 'online' && !offline && !(taskSession && Number(params.id) === 2)
      const buildId = FAKE_BUILD_ID
      return send(res, 200, {
        ok: true,
        computerId: params.id,
        online,
        ...(online ? { instanceId: '11111111-1111-4111-8111-111111111111', buildId } : {}),
        installedBuildId,
        latestBuildId: buildId,
        versions: [buildId],
        upToDate: online,
        platform: 'linux',
        arch: 'x64',
        syncStatus: online ? 'ok' : null,
        lastError: null,
        lastSyncAt: null,
      })
    }
    if (req.url === '/api/computer/upgradeDaemon') {
      if (daemonUpgrade?.state === 'idle') daemonUpgrade.state = 'installing'
      const buildId = params.buildId ?? daemonUpgrade?.latest ?? '20260816051456-6a335a4155d9'
      if (computer) computer = { ...computer, daemonSyncStatus: 'installing' }
      return send(res, 200, { accepted: true, buildId })
    }
    if (req.url === '/api/computer/resource') {
      return offline
        ? send(res, 503, { code: 'ComputerOffline', message: 'offline' })
        : send(
            res,
            200,
            sessionVisuals
              ? {
                  ...resource,
                  activeSessionCount: 1,
                  sessions: [
                    {
                      sessionId: 202,
                      taskId: 81,
                      agentId: 102,
                      runtimeType: 'claude',
                      taskTitle: 'Session 状态视觉验收',
                      agentName: 'Visual Agent 2',
                      isolation: 'cgroup',
                      cpu: { cores: 0.2, quotaCores: 4, throttleRatio: 0 },
                      memory: {
                        currentBytes: 134_217_728,
                        peakBytes: 201_326_592,
                        maxBytes: 8_589_934_592,
                        oomKilled: false,
                      },
                      io: { readBps: 1024, writeBps: 2048 },
                      pids: { current: 7, max: 512 },
                      breaker: { state: 'normal', dimension: null, since: null },
                      activity: {
                        status: 'idle',
                        runtimeOutputAgeMs: null,
                        turnAgeMs: null,
                        idleDeadlineMs: null,
                      },
                    },
                  ],
                }
              : resource,
          )
    }
    if (req.url === '/api/computer/runtimeInfo') {
      if (offline || (ownership && params.id === 2)) {
        return send(res, 503, { code: 'ComputerOffline', message: 'offline' })
      }
      if (ownership && params.id === 1) {
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      return send(res, 200, {
        ...runtimeInfo,
        items: runtimeInfo.items.map((item) =>
          item.type === 'codebuddy'
            ? {
                ...item,
                login: {
                  state: codeBuddyAuthenticated ? 'logged-in' : 'none',
                  accountName: codeBuddyAuthenticated ? '测试账号' : null,
                },
              }
            : item,
        ),
      })
    }
    if (req.url === '/api/computer/runtimeInstall') {
      const item = runtimeInfo.items.find((entry) => entry.type === params.runtimeType)
      if (item) {
        item.installing = true
        item.availability = 'unavailable'
        item.unavailableReason = '未安装'
      }
      setTimeout(() => {
        if (!item) return
        item.installing = false
        if (codeBuddyInstallMode === 'fail') {
          item.availability = 'unavailable'
          item.error = '安装失败：下载超时'
          // 单行短错误：用来证明 fitContent 下错误详情保持紧凑，不会撑成 33vh 空壳。
          item.errorDetail = 'ETIMEDOUT 10.0.0.1:443（下载超时）'
        } else {
          item.availability = 'available'
          item.unavailableReason = undefined
          item.error = undefined
          item.errorDetail = undefined
        }
      }, 1500)
      return send(res, 200, { installing: true })
    }
    if (req.url === '/__test/codebuddy-install-mode') {
      codeBuddyInstallMode = String(params.mode ?? 'success')
      return send(res, 200, { ok: true })
    }
    if (req.url === '/api/computer/runtimeProbe') {
      if (
        codeBuddyProbeMode === 'login-expired' ||
        (params.runtimeType === 'codebuddy' && !codeBuddyAuthenticated)
      ) {
        return send(res, 200, { ok: false, code: 'LoginExpired', latencyMs: 900 })
      }
      return send(res, 200, { ok: true, latencyMs: 900 })
    }
    if (req.url === '/api/agent/modelOptions') {
      if (codeBuddyModelOptionsThrow && params.runtimeType === 'codebuddy') {
        return send(res, 500, { code: 'InternalError', message: '读取模型列表失败' })
      }
      if (offline || (ownership && params.computerId === 2)) {
        return send(res, 503, { code: 'ComputerOffline', message: 'offline' })
      }
      if (params.runtimeType === 'deepseekharness') {
        return send(res, 200, {
          modelApis: ['openai.chat', 'anthropic.messages', 'openai.responses'],
          reasoningEfforts: [null],
          toolsModes: ['ptc', 'native'],
          builtinModels: {
            supported: false,
            loggedIn: false,
            account: null,
            items: [],
            emptyMessage: '请使用自配模型',
          },
        })
      }
      if (params.runtimeType === 'pi') {
        return send(res, 200, {
          modelApis: ['openai.chat', 'anthropic.messages'],
          reasoningEfforts: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
          toolsModes: ['native', 'codemode'],
          builtinModels: {
            supported: true,
            loggedIn: true,
            account: null,
            items: [
              {
                value: '',
                displayName: '默认模型',
                description: '使用该编程引擎自身登录与默认模型',
              },
            ],
            emptyMessage: '',
          },
        })
      }
      if (params.runtimeType === 'codebuddy') {
        return send(res, 200, {
          modelApis: ['openai.chat'],
          reasoningEfforts: [null],
          toolsModes: [],
          builtinModels: {
            supported: true,
            loggedIn: codeBuddyAuthenticated,
            account: null,
            items:
              codeBuddyAuthenticated &&
              !codeBuddyModelOptionsError &&
              !codeBuddyModelsEmpty &&
              !codeBuddyUnavailable
                ? codeBuddyManyModels
                  ? Array.from({ length: 17 }, (_, index) => ({
                      value: index === 0 ? '' : `model-${index}`,
                      displayName: index === 0 ? '默认模型' : `CodeBuddy 模型 ${index}`,
                      description: index === 0 ? '跟随 CodeBuddy 账号的默认模型' : '自动选择模型',
                    }))
                  : [
                      {
                        value: '',
                        displayName: '默认模型',
                        description: '跟随 CodeBuddy 账号的默认模型',
                      },
                      {
                        value: 'hy4-preview',
                        displayName: 'Hy4 preview',
                        description: '',
                      },
                      { value: 'glm-5.3', displayName: 'GLM-5.3', description: '' },
                    ]
                : [],
            status: codeBuddyUnavailable
              ? 'not-installed'
              : !codeBuddyAuthenticated
                ? 'logged-out'
                : codeBuddyModelOptionsError
                  ? 'read-failed'
                  : codeBuddyModelsEmpty
                    ? 'empty'
                    : 'ok',
            emptyMessage: codeBuddyUnavailable
              ? 'CodeBuddy 未安装或无法启动'
              : !codeBuddyAuthenticated
                ? '登录后可使用 CodeBuddy 内置模型'
                : codeBuddyModelOptionsError
                  ? '读取 CodeBuddy 模型列表失败，请重试'
                  : codeBuddyModelsEmpty
                    ? 'CodeBuddy 当前没有返回可用模型'
                    : '',
          },
        })
      }
      return send(res, 200, {
        modelApis: ['anthropic.messages'],
        reasoningEfforts: [null, 'high'],
        toolsModes: [],
        builtinModels: {
          supported: true,
          loggedIn: true,
          account: { email: 'test@example.com' },
          items: [
            { value: '', displayName: 'Claude Default', description: 'Runtime default model' },
          ],
          emptyMessage: '',
        },
      })
    }
    if (req.url === '/api/codebuddy/authStart') {
      return send(res, 200, {
        attemptId: params.attemptId,
        authUrl: `http://${req.headers.host}/__test/codebuddy-login`,
        expiresAt: Date.now() + 300_000,
        linkExpiresAt: Date.now() + codeBuddyLinkTtlMs,
      })
    }
    if (req.url === '/api/codebuddy/authStatus') {
      if (codeBuddyAuthMode === 'succeeded') codeBuddyAuthenticated = true
      return send(res, 200, {
        status: codeBuddyAuthMode,
        ...(codeBuddyAuthMode === 'failed'
          ? { error: 'CodeBuddy 登录未完成，请重试', errorDetail: 'Authentication failed' }
          : {}),
      })
    }
    if (req.url === '/api/codebuddy/authCancel') return send(res, 200, { cancelled: true })
    if (requestUrl.pathname === '/__test/codebuddy-login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end('<!doctype html><title>CodeBuddy Login</title><p>Login complete</p>')
    }
    return send(res, 500, {
      code: 'UnexpectedRoute',
      message: `Unexpected ${req.method} ${req.url}`,
      data: { requests },
    })
  })
  .listen(port, host, () => console.log(`fake computer server ${host}:${port}`))

const wsServer = new WebSocketServer({
  server,
  path: '/api/ws/stream',
  verifyClient({ req }, done) {
    const protocols = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
    const tokenProtocol = protocols[1]
    const token = tokenProtocol?.startsWith('beecodeai.token.')
      ? tokenProtocol.slice('beecodeai.token.'.length)
      : undefined
    const accepted =
      protocols.length === 2 &&
      protocols[0] === 'beecodeai.session' &&
      Boolean(token) &&
      validHumanSessions.has(token)
    done(accepted, accepted ? undefined : 401, accepted ? undefined : 'Authentication required')
  },
  handleProtocols(protocols) {
    return protocols.has('beecodeai.session') ? 'beecodeai.session' : false
  },
})
wsServer.on('connection', (socket, request) => {
  wsConnections += 1
  const tokenProtocol = String(request.headers['sec-websocket-protocol'] ?? '')
    .split(',')
    .map((value) => value.trim())
    .find((value) => value.startsWith('beecodeai.token.'))
  const token = tokenProtocol.slice('beecodeai.token.'.length)
  const sockets = wsSocketsByToken.get(token) ?? new Set()
  sockets.add(socket)
  wsSocketsByToken.set(token, sockets)
  socket.once('close', () => {
    sockets.delete(socket)
    if (sockets.size === 0) wsSocketsByToken.delete(token)
  })
  socket.on('message', (raw) => {
    const frame = JSON.parse(String(raw))
    if (frame.type === 'ping') {
      socket.send(JSON.stringify({ type: 'pong' }))
      return
    }
    if (frame.type === 'subscribe') {
      if (messageStoreMissing && (frame.sessionId === 201 || frame.sessionId === 202)) {
        socket.send(
          JSON.stringify({
            type: 'subscribe-response',
            requestId: frame.requestId,
            ok: false,
            error: {
              code: 'MessageStoreNotFound',
              message: `会话 ${frame.sessionId} 的消息记录不存在`,
            },
          }),
        )
        return
      }
      socket.send(
        JSON.stringify({
          type: 'subscribe-response',
          requestId: frame.requestId,
          ok: true,
          result: { status: 'idle' },
        }),
      )
      if (gooseMessages && frame.sessionId === 41) {
        const events = circuitBreakerNotice
          ? gooseMessageEvents.map((event) =>
              event.type === 'SessionTerminated'
                ? {
                    ...event,
                    data: {
                      reason: 'dead',
                      code: 'RUNTIME_WORKER_CLOSE_FAILED',
                      message:
                        'runtime close failed: DeepSeek Harness ACP session/close timed out after 2000ms',
                      notice:
                        '⚠️ 系统提醒：你的会话因「进程数接近上限」被资源熔断终止。\n- 触发指标: pidsCurrent=1022, pidsMax=1024\n- 持续: 25.0s\n\n请先确认并停止会持续消耗该资源的行为（死循环、无限递归、无限派生子进程、内存泄漏等），改好后再继续；否则该会话会被再次终止。',
                    },
                  }
                : event,
            )
          : gooseMessageEvents
        for (const event of events) {
          if (event.seq > (frame.lastSeq ?? 0)) {
            socket.send(JSON.stringify({ type: 'session-event', event }))
          }
        }
      }
      if (dshMessages && frame.sessionId === 41) {
        for (const event of dshMessageEvents) {
          if (event.seq > (frame.lastSeq ?? 0)) {
            socket.send(JSON.stringify({ type: 'session-event', event }))
          }
        }
      }
      if (piMessages && frame.sessionId === 41) {
        for (const event of piMessageEvents) {
          if (event.seq > (frame.lastSeq ?? 0)) {
            socket.send(JSON.stringify({ type: 'session-event', event }))
          }
        }
      }
      return
    }
    if (frame.type === 'unsubscribe') {
      socket.send(
        JSON.stringify({
          type: 'unsubscribe-response',
          requestId: frame.requestId,
          ok: true,
        }),
      )
    }
  })
})
