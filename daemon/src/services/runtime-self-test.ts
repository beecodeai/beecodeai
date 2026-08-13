import type { SessionServerClient } from '../session-manager/server-client'
import { selfTestModelProvider } from './model-provider-self-test'

interface SelfTestServerClient {
  getExecutionContext: SessionServerClient['getExecutionContext']
  materializeProvider: SessionServerClient['materializeProvider']
}

export function createRuntimeSelfTestOperations(options: {
  server(): SelfTestServerClient
  testProvider?: typeof selfTestModelProvider
}) {
  const testProvider = options.testProvider ?? selfTestModelProvider
  return {
    async providerSelfTest(sessionId: string, providerId: string) {
      const server = options.server()
      const context = await server.getExecutionContext({ sessionId: sessionId })
      if (context.agent.providerId !== providerId)
        throw new Error('Invalid Provider self-test relationship')
      const provider = await server.materializeProvider(sessionId, providerId)
      return testProvider(provider.env)
    },
    async agentSelfTest(sessionId: string, agentId: string) {
      const server = options.server()
      const context = await server.getExecutionContext({ sessionId: sessionId, agentId: agentId })
      if (context.agent.id !== agentId || context.session.agentId !== agentId)
        throw new Error('Invalid Agent self-test relationship')
      if (!context.agent.providerId) throw new Error('Agent self-test requires a Provider')
      const provider = await server.materializeProvider(sessionId, context.agent.providerId)
      return { agentId: agentId, ...(await testProvider(provider.env)) }
    },
  }
}
