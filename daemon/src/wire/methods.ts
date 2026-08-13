/** Final Daemon execution RPC method table. Center business methods live on Server. */
export const Methods = {
  daemon: {
    computerHealth: 'daemon/computer/health',
  },
  pullRequest: {
    view: 'daemon/pullRequest/view',
    merge: 'daemon/pullRequest/merge',
  },
  session: {
    ensure: 'daemon/session/ensure',
    stop: 'daemon/session/stop',
    status: 'daemon/session/status',
    eventsAvailable: 'daemon/session/eventsAvailable',
    messages: 'daemon/session/messages',
    messagesStream: 'daemon/session/messagesStream',
    cleanup: 'daemon/session/cleanup',
    interrupt: 'daemon/session/interrupt',
    close: 'daemon/session/close',
    abandon: 'daemon/session/abandon',
    gitStatus: 'daemon/session/gitStatus',
    contextUsage: 'daemon/session/contextUsage',
  },
  heavy: {
    start: 'daemon/heavy/start',
    list: 'daemon/heavy/list',
    stop: 'daemon/heavy/stop',
  },
  runtime: {
    listModels: 'daemon/runtime/listModels',
    resource: 'daemon/runtime/resource',
    runtimeInfo: 'daemon/runtime/runtimeInfo',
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
} as const

export type MethodPath =
  | (typeof Methods.daemon)[keyof typeof Methods.daemon]
  | (typeof Methods.pullRequest)[keyof typeof Methods.pullRequest]
  | (typeof Methods.session)[keyof typeof Methods.session]
  | (typeof Methods.heavy)[keyof typeof Methods.heavy]
  | (typeof Methods.runtime)[keyof typeof Methods.runtime]
  | (typeof Methods.runtimeWorker)[keyof typeof Methods.runtimeWorker]

export type ModuleName = keyof typeof Methods
