/** Final Daemon execution RPC method table. Center business methods live on Server. */
export const Methods = {
  computer: {
    verify: 'daemon/computer/verify',
  },
  gitea: {
    configure: 'daemon/gitea/configure',
    status: 'daemon/gitea/status',
    clear: 'daemon/gitea/clear',
  },
  gitKey: {
    status: 'daemon/gitKey/status',
    generate: 'daemon/gitKey/generate',
  },
  skill: { list: 'daemon/skill/list', read: 'daemon/skill/read' },
  agent: {
    modelOptions: 'daemon/agent/modelOptions',
  },
  codebuddy: {
    authStart: 'daemon/codebuddy/authStart',
    authStatus: 'daemon/codebuddy/authStatus',
    authCancel: 'daemon/codebuddy/authCancel',
    authLogout: 'daemon/codebuddy/authLogout',
  },
  acceptance: {
    terminateWorker: 'daemon/acceptance/terminateWorker',
    terminateSelf: 'daemon/acceptance/terminateSelf',
    terminateSelfGracefully: 'daemon/acceptance/terminateSelfGracefully',
  },
  pullRequest: {
    view: 'daemon/pullRequest/view',
    status: 'daemon/pullRequest/status',
    merge: 'daemon/pullRequest/merge',
    close: 'daemon/pullRequest/close',
    update: 'daemon/pullRequest/update',
    create: 'daemon/pullRequest/create',
    list: 'daemon/pullRequest/list',
  },
  session: {
    ensure: 'daemon/session/ensure',
    stop: 'daemon/session/stop',
    status: 'daemon/session/status',
    eventsAvailable: 'daemon/session/eventsAvailable',
    messages: 'daemon/session/messages',
    messagesStream: 'daemon/session/messagesStream',
    interrupt: 'daemon/session/interrupt',
    close: 'daemon/session/close',
    abandon: 'daemon/session/abandon',
    requestReset: 'daemon/session/requestReset',
    gitStatus: 'daemon/session/gitStatus',
    contextUsage: 'daemon/session/contextUsage',
    runtimeInfo: 'daemon/session/runtimeInfo',
    readUnread: 'daemon/session/readUnread',
    credentialUse: 'daemon/session/credentialUse',
    credentialCleanup: 'daemon/session/credentialCleanup',
    repoUse: 'daemon/session/repoUse',
  },
  heavy: {
    start: 'daemon/heavy/start',
    list: 'daemon/heavy/list',
    stop: 'daemon/heavy/stop',
  },
  dependency: {
    install: 'daemon/dependency/install',
  },
  runtime: {
    install: 'daemon/runtime/install',
    resource: 'daemon/runtime/resource',
    runtimeInfo: 'daemon/runtime/runtimeInfo',
    credential: 'daemon/runtime/credential',
    probe: 'daemon/runtime/probe',
    usage: 'daemon/runtime/usage',
    providerSelfTest: 'daemon/runtime/providerSelfTest',
    performanceSummary: 'daemon/runtime/modelPerformanceSummary',
    performanceList: 'daemon/runtime/modelPerformanceList',
  },
  usage: {
    ccusageStatus: 'daemon/usage/ccusageStatus',
    ccusageInstall: 'daemon/usage/ccusageInstall',
  },
  runtimeWorker: {
    attach: 'daemon/runtimeWorker/attach',
    bootstrap: 'daemon/runtimeWorker/bootstrap',
    startupResult: 'daemon/runtimeWorker/startupResult',
    messageCommitted: 'daemon/runtimeWorker/messageCommitted',
    interruptUnsettled: 'daemon/runtimeWorker/interruptUnsettled',
  },
  workfile: {
    validate: 'daemon/workfile/validate',
    read: 'daemon/workfile/read',
  },
} as const

export type MethodPath =
  | (typeof Methods.computer)[keyof typeof Methods.computer]
  | (typeof Methods.gitea)[keyof typeof Methods.gitea]
  | (typeof Methods.gitKey)[keyof typeof Methods.gitKey]
  | (typeof Methods.skill)[keyof typeof Methods.skill]
  | (typeof Methods.agent)[keyof typeof Methods.agent]
  | (typeof Methods.codebuddy)[keyof typeof Methods.codebuddy]
  | (typeof Methods.acceptance)[keyof typeof Methods.acceptance]
  | (typeof Methods.pullRequest)[keyof typeof Methods.pullRequest]
  | (typeof Methods.session)[keyof typeof Methods.session]
  | (typeof Methods.heavy)[keyof typeof Methods.heavy]
  | (typeof Methods.dependency)[keyof typeof Methods.dependency]
  | (typeof Methods.runtime)[keyof typeof Methods.runtime]
  | (typeof Methods.usage)[keyof typeof Methods.usage]
  | (typeof Methods.runtimeWorker)[keyof typeof Methods.runtimeWorker]
  | (typeof Methods.workfile)[keyof typeof Methods.workfile]

export type ModuleName = keyof typeof Methods
