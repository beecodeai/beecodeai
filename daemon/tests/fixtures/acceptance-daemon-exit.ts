import { buildApp } from '../../src/app-builder'
import { scheduleAbnormalExit } from '../../src/daemon-process'
import { createRouter } from '../../src/router-setup'
import { SessionRegistry } from '../../src/session/registry'
import { DaemonTransport } from '../../src/transport/daemon-transport'

const registry = new SessionRegistry({ idleTimeoutMs: 0 })
process.env.BEECODEAI_ENV = 'acceptance'
const app = buildApp({
  registry,
  instanceId: 'daemon-instance-1',
  router: createRouter({
    acceptanceOperations: {
      getIdentity: () => ({ computerId: 41, daemonInstanceId: 'daemon-instance-1' }),
      terminateWorker: async () => {
        throw new Error('not used by this fixture')
      },
      scheduleAbnormalExit,
    },
  }),
})
const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
const { port } = await transport.start()
process.stdout.write(`ACCEPTANCE_DAEMON_READY ${port}\n`)
