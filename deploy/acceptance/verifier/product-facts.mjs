const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

export async function waitForProductFact(
  read,
  { timeoutMs = 120_000, intervalMs = 250, label = 'Product fact' } = {},
) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error(`${label} deadline exceeded`)
    await delay(intervalMs)
  }
}

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function assertCheckpoint(status, expected) {
  const checkpoint = status?.checkpoint
  if (
    !isRecord(checkpoint) ||
    checkpoint.taskId !== expected.taskId ||
    checkpoint.agentId !== expected.agentId ||
    checkpoint.runtimeType !== expected.runtimeType ||
    typeof checkpoint.runtimeSessionId !== 'string' ||
    !checkpoint.runtimeSessionId
  ) {
    throw new Error('Session checkpoint identity is not canonically bound')
  }
  return {
    sessionId: expected.sessionId,
    runtimeType: checkpoint.runtimeType,
    runtimeSessionId: checkpoint.runtimeSessionId,
  }
}

export function assertSameIdentity(actual, expected) {
  if (
    actual.sessionId !== expected.sessionId ||
    actual.runtimeType !== expected.runtimeType ||
    actual.runtimeSessionId !== expected.runtimeSessionId
  ) {
    throw new Error('Session Runtime identity changed')
  }
}

export function assertReplayPrefix(replayed, observed) {
  const prefix = replayed.slice(0, observed.length)
  if (
    prefix.length !== observed.length ||
    prefix.some((event, index) => JSON.stringify(event) !== JSON.stringify(observed[index]))
  ) {
    throw new Error('Session event replay did not preserve the observed prefix')
  }
  const eventKeys = replayed.map((event) => `${event.sessionId}:${event.seq}`)
  if (new Set(eventKeys).size !== eventKeys.length) {
    throw new Error('Session event replay contains a duplicate Session event')
  }
}
