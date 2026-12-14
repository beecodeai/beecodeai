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

export function parseDaemonInstallConfig(value) {
  if (typeof value !== 'string' || !value.startsWith('beecodeai_')) {
    throw new Error('computer/installConfig returned an invalid daemonInstallConfig')
  }
  let parsed
  try {
    parsed = JSON.parse(Buffer.from(value.slice('beecodeai_'.length), 'base64url').toString('utf8'))
  } catch {
    throw new Error('computer/installConfig returned an invalid daemonInstallConfig')
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.keys(parsed).sort().join(',') !== 'computerId,enrollmentCode,serverUrl' ||
    !Number.isSafeInteger(parsed.computerId) ||
    parsed.computerId <= 0 ||
    typeof parsed.serverUrl !== 'string' ||
    new URL(parsed.serverUrl).origin !== parsed.serverUrl ||
    typeof parsed.enrollmentCode !== 'string' ||
    !/^[A-Za-z0-9_-]{12}$/.test(parsed.enrollmentCode)
  ) {
    throw new Error('computer/installConfig returned an invalid daemonInstallConfig')
  }
  return parsed
}

export async function enrollComputerForAcceptance({ installConfig, fetchImpl = fetch }) {
  // 安装配置码按地址一份；第一项是默认项（Server 的 resolveInstallAddresses 保证）。
  const option = installConfig.installOptions?.[0]
  const install = parseDaemonInstallConfig(option?.daemonInstallConfig)
  if (
    install.computerId !== installConfig.computerId ||
    install.serverUrl !== option.serverUrl
  ) {
    throw new Error('computer/installConfig response identity does not match its encoded config')
  }
  const response = await fetchImpl(new URL('/api/daemon/computer/enroll', install.serverUrl), {
    method: 'POST',
    redirect: 'error',
    headers: {
      authorization: `Bearer ${install.enrollmentCode}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ computerId: install.computerId }),
  })
  let body
  try {
    body = await response.json()
  } catch {
    throw new Error(`daemon/computer/enroll returned invalid JSON (${response.status})`)
  }
  if (!response.ok) {
    if (
      body !== null &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      typeof body.code === 'string' &&
      body.code.length > 0 &&
      typeof body.message === 'string'
    ) {
      const error = new Error(`${body.code}: ${body.message}`)
      error.code = body.code
      if (body.data !== undefined) error.data = body.data
      throw error
    }
    throw new Error(`daemon/computer/enroll failed with HTTP ${response.status}`)
  }
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).sort().join(',') !== 'computerToken' ||
    typeof body.computerToken !== 'string' ||
    !/^[1-9][0-9]*\.[A-Za-z0-9_-]{43}$/.test(body.computerToken) ||
    !body.computerToken.startsWith(`${install.computerId}.`)
  ) {
    throw new Error('daemon/computer/enroll returned an invalid final Computer config')
  }
  // 精简后的 enroll 契约只回 computerToken；computerId/serverUrl 以配置码为准。
  return {
    computerId: install.computerId,
    serverUrl: install.serverUrl,
    computerToken: body.computerToken,
  }
}
