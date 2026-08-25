export function readDeferredComputerId(input, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    let text = ''
    let settled = false
    let timer
    const cleanup = () => {
      clearTimeout(timer)
      input.off('data', onData)
      input.off('end', onEnd)
      input.off('error', onError)
      input.pause?.()
    }
    const finish = (operation) => {
      if (settled) return
      settled = true
      cleanup()
      operation()
    }
    const fail = (error) => finish(() => reject(error))
    const onData = (chunk) => {
      text += chunk.toString()
      if (Buffer.byteLength(text) > 257) fail(new Error('Deferred Computer ID is invalid'))
    }
    const onEnd = () => {
      if (text.length === 0) return fail(new Error('Deferred input ended before a Computer ID'))
      if (!text.endsWith('\n') || text.slice(0, -1).includes('\n')) {
        return fail(new Error('Deferred input must contain exactly one Computer ID'))
      }
      const computerId = Number(text.slice(0, -1))
      if (!Number.isSafeInteger(computerId) || computerId <= 0) {
        return fail(new Error('Deferred Computer ID is invalid'))
      }
      finish(() => resolve(computerId))
    }
    const onError = (error) => fail(error instanceof Error ? error : new Error(String(error)))
    timer = setTimeout(() => fail(new Error('Deferred Computer ID deadline exceeded')), timeoutMs)
    input.on('data', onData)
    input.once('end', onEnd)
    input.once('error', onError)
    input.resume?.()
  })
}

export async function prepareComputerIdentity({
  deferComputer,
  input,
  createComputer,
  getComputer,
}) {
  if (!deferComputer) {
    const created = await createComputer()
    if (!Number.isSafeInteger(created?.computerId) || created.computerId <= 0) {
      throw new Error('computer/create returned an invalid computerId')
    }
    return created.computerId
  }
  const computerId = await readDeferredComputerId(input)
  const existing = await getComputer(computerId)
  if (existing?.id !== computerId) {
    throw new Error('Deferred Computer ID does not match Server state')
  }
  return computerId
}
