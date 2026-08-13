/**
 * Wire 协议 v4 方法表 — 两段式 {module}/{action}
 *
 * 替代 v3 平铺的 method 字符串。详见 docs/wire-protocol-v4.md §1.4 + §11.4。
 */

export const Methods = {
  daemon: {
    ping: 'daemon/ping',
    info: 'daemon/info',
    computerHealth: 'daemon/computer/health',
  },
  modelProvider: {
    list: 'model-provider/list',
    get: 'model-provider/get',
    create: 'model-provider/create',
    update: 'model-provider/update',
    delete: 'model-provider/delete',
    selfTest: 'model-provider/selfTest',
  },
  agent: {
    list: 'agent/list',
    get: 'agent/get',
    create: 'agent/create',
    update: 'agent/update',
    delete: 'agent/delete',
    selfTest: 'agent/selfTest',
    testMessageDelivery: 'agent/testMessageDelivery',
  },
  memory: {
    list: 'memory/list',
    add: 'memory/add',
    reinforce: 'memory/reinforce',
    edit: 'memory/edit',
    forget: 'memory/forget',
    restore: 'memory/restore',
    purge: 'memory/purge',
  },
  repo: {
    list: 'repo/list',
    get: 'repo/get',
    create: 'repo/create',
    update: 'repo/update',
    delete: 'repo/delete',
  },
  task: {
    list: 'task/list',
    get: 'task/get',
    create: 'task/create',
    update: 'task/update',
    updateAutoFollowUp: 'task/updateAutoFollowUp',
    close: 'task/close',
    reopen: 'task/reopen',
    updateAgents: 'task/updateAgents',
    link: 'task/link',
    copy: 'task/copy',
    getEvents: 'task/getEvents',
    trigger: 'task/trigger',
  },
  comment: {
    list: 'comment/list',
    create: 'comment/create',
  },
  pullRequest: {
    view: 'pull-request/view',
    merge: 'pull-request/merge',
  },
  session: {
    list: 'session/list',
    get: 'session/get',
    getMessages: 'session/getMessages',
    interrupt: 'session/interrupt',
    close: 'session/close',
    abandon: 'session/abandon',
    getContextUsage: 'session/getContextUsage',
    gitStatus: 'session/gitStatus',
    ensure: 'daemon/session/ensure',
    stop: 'daemon/session/stop',
    status: 'daemon/session/status',
    eventsAvailable: 'daemon/session/events-available',
    messages: 'daemon/session/messages',
    messagesStream: 'daemon/session/messages-stream',
    cleanup: 'daemon/session/cleanup',
    localInterrupt: 'daemon/session/interrupt',
    localClose: 'daemon/session/close',
    localAbandon: 'daemon/session/abandon',
    localGitStatus: 'daemon/session/git-status',
    localContextUsage: 'daemon/session/context-usage',
  },
  collection: {
    list: 'collection/list',
    get: 'collection/get',
    create: 'collection/create',
    update: 'collection/update',
    delete: 'collection/delete',
  },
  heavy: {
    start: 'daemon/heavy/start',
    list: 'daemon/heavy/list',
    stop: 'daemon/heavy/stop',
  },
  runtime: {
    models: 'daemon/runtime/models',
    resource: 'daemon/runtime/resource',
    runtimeInfo: 'daemon/runtime/runtime-info',
    usage: 'daemon/runtime/usage',
    providerSelfTest: 'daemon/runtime/provider-self-test',
    agentSelfTest: 'daemon/runtime/agent-self-test',
  },
  runtimeWorker: {
    attach: 'runtimeWorker/attach',
    bootstrap: 'runtimeWorker/bootstrap',
    startupResult: 'runtimeWorker/startupResult',
    messageCommitted: 'runtimeWorker/messageCommitted',
  },
  credential: {
    list: 'credential/list',
    get: 'credential/get',
    create: 'credential/create',
    update: 'credential/update',
    delete: 'credential/delete',
  },
} as const

/** 所有合法 method 路径的扁平类型 */
export type MethodPath =
  | (typeof Methods.daemon)[keyof typeof Methods.daemon]
  | (typeof Methods.modelProvider)[keyof typeof Methods.modelProvider]
  | (typeof Methods.agent)[keyof typeof Methods.agent]
  | (typeof Methods.memory)[keyof typeof Methods.memory]
  | (typeof Methods.repo)[keyof typeof Methods.repo]
  | (typeof Methods.task)[keyof typeof Methods.task]
  | (typeof Methods.comment)[keyof typeof Methods.comment]
  | (typeof Methods.pullRequest)[keyof typeof Methods.pullRequest]
  | (typeof Methods.session)[keyof typeof Methods.session]
  | (typeof Methods.collection)[keyof typeof Methods.collection]
  | (typeof Methods.heavy)[keyof typeof Methods.heavy]
  | (typeof Methods.runtime)[keyof typeof Methods.runtime]
  | (typeof Methods.runtimeWorker)[keyof typeof Methods.runtimeWorker]
  | (typeof Methods.credential)[keyof typeof Methods.credential]

/** 合法模块名 */
export type ModuleName = keyof typeof Methods
