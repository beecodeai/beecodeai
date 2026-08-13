/** Final Daemon execution RPC method table. Center business methods live on Server. */
export const Methods = {
  daemon: {
    computerHealth: 'daemon/computer/health',
  },
  pullRequest: {
    view: 'daemon/pull-request/view',
    merge: 'daemon/pull-request/merge',
  },
  session: {
    ensure: 'daemon/session/ensure',
    stop: 'daemon/session/stop',
    status: 'daemon/session/status',
    eventsAvailable: 'daemon/session/events-available',
    messages: 'daemon/session/messages',
    messagesStream: 'daemon/session/messages-stream',
    cleanup: 'daemon/session/cleanup',
    interrupt: 'daemon/session/interrupt',
    close: 'daemon/session/close',
    abandon: 'daemon/session/abandon',
    gitStatus: 'daemon/session/git-status',
    contextUsage: 'daemon/session/context-usage',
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
} as const

export type MethodPath =
  | (typeof Methods.daemon)[keyof typeof Methods.daemon]
  | (typeof Methods.pullRequest)[keyof typeof Methods.pullRequest]
  | (typeof Methods.session)[keyof typeof Methods.session]
  | (typeof Methods.heavy)[keyof typeof Methods.heavy]
  | (typeof Methods.runtime)[keyof typeof Methods.runtime]
  | (typeof Methods.runtimeWorker)[keyof typeof Methods.runtimeWorker]

export type ModuleName = keyof typeof Methods
