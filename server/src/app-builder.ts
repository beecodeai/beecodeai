import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import {
  ArtifactFetchError,
  ArtifactsCacheUnavailableError,
  ArtifactsUnavailableError,
  ensureArtifactFile,
  ensureArtifactOriginal,
  resolveArtifactsCacheDir,
} from './artifact-cache.js'
import { readAttachmentBinary } from './attachment-binary.js'
import { recordAuditFailure } from './audit.js'
import { type BinaryResult, isBinaryResult } from './binary-result.js'
import { CLIENT_IP_HEADER } from './client-ip.js'
import { resolveArtifactsBaseUrl } from './cloud-manifest.js'
import { apiCors } from './cors-origin.js'
import {
  listDaemonBuildIds,
  readDaemonArtifactMetadata,
  resolveArtifactDisplayName,
} from './daemon-artifacts.js'
import {
  buildPosixInstallBootstrap,
  buildWindowsInstallBootstrap,
  DEPLOYMENT_CODE_PATTERN,
} from './daemon-install-bootstrap.js'
import type { ServerDependencies } from './dependencies.js'
import { errorCodeToHttpStatus, RpcError } from './errors.js'
import {
  contentSecurityPolicyForMediaType,
  fileResponseSecurityHeaders,
} from './file-response-security.js'
import {
  type HealthSource,
  livenessHealth,
  readinessHealth,
  STATIC_READY_HEALTH,
} from './health-response.js'
import {
  JsonRequestParseError,
  jsonResult,
  publicRpcError,
  readJsonRequest,
  requestBytes,
} from './http-observability.js'
import { authorizeFileAccess } from './human-file-access.js'
import { projectHumanRpcResult } from './human-projection.js'
import {
  authenticateComputerToken,
  authenticateProgramToken,
  authenticateRpcRequest,
  isProgramAuthorization,
} from './human-request-auth.js'
import { audienceOf } from './method-policy.js'
import { assertActorNotReadOnly } from './read-only.js'
import { type RepoReadActor, resolveRepoReadActor } from './repo-visibility.js'
import { logHttpIn, logHttpOut } from './request-logger.js'
import { REQUEST_ORIGIN_HEADER, resolveInstallOrigin } from './request-origin.js'
import type { Router } from './router.js'
import { type ComputerPrincipal, type HumanPrincipal, makeHandlerCtx } from './rpc.js'
import {
  deploymentDisplayTitle,
  injectWebTitle,
  readServerDeployment,
} from './server-deployment.js'
import { readWorkfileBinary } from './workfile-binary.js'
import {
  handleWorkfileUploadChunk,
  WORKFILE_UPLOAD_CHUNK_MAX_BYTES,
} from './workfile-upload-routes.js'
export interface AppDeps {
  deps: ServerDependencies
  router: Router
  buildId?: string
  webRoot?: string
  artifactsRoot?: string
  ensureFirstReport?: () => Promise<void>
  deployment?: string | null
  serverId?: string | null
  /**
   * health 的生命周期来源。生产由 server.ts 传 ServerLifecycle（每次请求现查数据库）；
   * 不传时用 STATIC_READY_HEALTH 替身，只为测试与嵌入式构造保持兼容。
   */
  health?: HealthSource
  projectHumanResult?: typeof projectHumanRpcResult
}

function safeDownloadFilename(raw: string): string {
  const withoutControls = [...raw]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0
      return code > 0x1f && code !== 0x7f
    })
    .join('')
  const filename = withoutControls
    .replace(/[/\\]/g, '')
    .replace(/\p{Cf}/gu, '')
    .trim()
  return [...filename].slice(0, 128).join('')
}

export function contentDisposition(raw: string, download = false): string {
  const safe = safeDownloadFilename(raw) || 'download'
  const encoded = encodeURIComponent([...safe].slice(0, 128).join('')).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encoded}`
}

type ByteRange = { start: number; end: number } | null | 'invalid'

/** 解析单段 Range；多段、越界一律当作无效或忽略，和静态服务行为保持一致。 */
function parseByteRange(header: string | undefined, total: number): ByteRange {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const [, rawStart, rawEnd] = match
  if (rawStart === '' && rawEnd === '') return null
  let start: number
  let end: number
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid'
    start = Math.max(0, total - suffix)
    end = total - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? total - 1 : Number(rawEnd)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 'invalid'
  if (start < 0 || start >= total || end < start) return 'invalid'
  return { start, end: Math.min(end, total - 1) }
}

export function buildApp({
  deps,
  router,
  buildId,
  webRoot,
  artifactsRoot,
  ensureFirstReport,
  deployment = readServerDeployment(),
  serverId = null,
  health = STATIC_READY_HEALTH,
  projectHumanResult = projectHumanRpcResult,
}: AppDeps): Hono {
  const app = new Hono()
  app.use('/api/*', apiCors())
  const binaryStatus = (result: BinaryResult): number => {
    if (result.rangeNotSatisfiable) return 416
    return result.range || result.contentRange ? 206 : 200
  }
  const binaryResponse = (
    result: BinaryResult,
    requestId: string,
    disposition?: { requestedFilename: string | undefined; download: boolean },
  ): Response => {
    const headers: Record<string, string> = {
      'content-type': result.mediaType,
      'x-request-id': requestId,
      ...(result.acceptRanges ? { 'accept-ranges': 'bytes' } : {}),
      'content-length': String(result.rangeNotSatisfiable ? 0 : result.sizeBytes),
      ...fileResponseSecurityHeaders,
    }
    if (result.rangeNotSatisfiable) {
      headers['content-range'] = `bytes */${result.rangeNotSatisfiable.total}`
    } else if (result.contentRange) {
      // workfile：daemon 是真实服务窗口的唯一生产者，Server 原样 relay、不再解析范围字符串。
      headers['content-range'] = result.contentRange
    } else if (result.range) {
      headers['content-range'] =
        `bytes ${result.range.start}-${result.range.end}/${result.range.total}`
    }
    const csp = contentSecurityPolicyForMediaType(result.mediaType)
    if (csp) headers['content-security-policy'] = csp
    if (disposition) {
      const filename = safeDownloadFilename(disposition.requestedFilename ?? '') || result.filename
      headers['content-disposition'] = contentDisposition(filename, disposition.download)
    }
    const body = result.rangeNotSatisfiable ? null : result.stream
    return new Response(body, {
      status: binaryStatus(result),
      headers,
    })
  }
  app.on('GET', '/api/attachment/:file', async (ctx) => {
    const start = Date.now()
    const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
    const value = ctx.req.param('file')
    logHttpIn(requestId, ctx.req.method, ctx.req.path, requestBytes(ctx.req.raw))
    try {
      const tokens = new URL(ctx.req.url).searchParams.getAll('accessToken')
      let computerPrincipal: ComputerPrincipal | undefined
      let humanPrincipal: HumanPrincipal | undefined
      let actor: RepoReadActor | undefined
      if (tokens.length > 0)
        actor = await authorizeFileAccess(
          deps,
          tokens.length === 1 ? tokens[0] : undefined,
          `mention://attachment/${value}`,
        )
      else if (isProgramAuthorization(ctx.req.header('authorization'))) {
        // 程序令牌：以 owner 的 Human 主体读附件（无会话，不走文件访问签名）。
        humanPrincipal = await authenticateProgramToken(deps, ctx.req.header('authorization'))
        const programCtx = makeHandlerCtx(
          deps,
          requestId,
          { humanPrincipal },
          ctx.req.header(CLIENT_IP_HEADER),
          ctx.req.header(REQUEST_ORIGIN_HEADER),
        )
        assertActorNotReadOnly(programCtx, 'attachment/get')
        actor = (await resolveRepoReadActor(programCtx)) ?? undefined
      } else {
        computerPrincipal = await authenticateComputerToken(deps, ctx.req.header('authorization'))
        const computerCtx = makeHandlerCtx(
          deps,
          requestId,
          { computerPrincipal },
          ctx.req.header(CLIENT_IP_HEADER),
          ctx.req.header(REQUEST_ORIGIN_HEADER),
        )
        assertActorNotReadOnly(computerCtx, 'attachment/get')
        actor = (await resolveRepoReadActor(computerCtx)) ?? undefined
      }
      if (!actor)
        throw new RpcError('AuthenticationRequired', 'Authentication is required', undefined, 401)
      const result = await readAttachmentBinary(
        makeHandlerCtx(
          deps,
          requestId,
          computerPrincipal
            ? { computerPrincipal }
            : humanPrincipal
              ? { humanPrincipal }
              : undefined,
          ctx.req.header(CLIENT_IP_HEADER),
          ctx.req.header(REQUEST_ORIGIN_HEADER),
        ),
        value,
        actor,
        { rangeHeader: ctx.req.header('range') },
      )
      logHttpOut(
        requestId,
        ctx.req.method,
        ctx.req.path,
        binaryStatus(result),
        Date.now() - start,
        result.sizeBytes,
      )
      return binaryResponse(result, requestId, {
        requestedFilename: ctx.req.query('name'),
        download: ctx.req.query('download') === '1',
      })
    } catch (error) {
      const rpcError = publicRpcError(error, requestId, ctx.req.path)
      const body =
        rpcError.data === undefined
          ? { code: rpcError.code, message: rpcError.message }
          : { code: rpcError.code, message: rpcError.message, data: rpcError.data }
      const status = rpcError.httpStatus ?? errorCodeToHttpStatus(rpcError.code)
      const result = jsonResult(body, status, requestId, fileResponseSecurityHeaders)
      logHttpOut(
        requestId,
        ctx.req.method,
        ctx.req.path,
        status,
        Date.now() - start,
        result.bytes,
        result.text,
      )
      return result.response
    }
  })
  app.on('GET', '/api/workfile/:computerId/:file', async (ctx) => {
    const start = Date.now()
    const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
    const value = `${ctx.req.param('computerId')}/${ctx.req.param('file')}`
    logHttpIn(requestId, ctx.req.method, ctx.req.path, requestBytes(ctx.req.raw))
    try {
      const tokens = new URL(ctx.req.url).searchParams.getAll('accessToken')
      let computerPrincipal: ComputerPrincipal | undefined
      let actor: RepoReadActor | undefined
      if (tokens.length > 0)
        actor = await authorizeFileAccess(
          deps,
          tokens.length === 1 ? tokens[0] : undefined,
          `mention://workfile/${value}`,
        )
      else {
        computerPrincipal = await authenticateComputerToken(deps, ctx.req.header('authorization'))
        const computerCtx = makeHandlerCtx(
          deps,
          requestId,
          { computerPrincipal },
          ctx.req.header(CLIENT_IP_HEADER),
          ctx.req.header(REQUEST_ORIGIN_HEADER),
        )
        if (audienceOf('workfile/read') !== 'computer')
          throw new RpcError('InternalError', 'workfile/read 访问策略配置错误')
        assertActorNotReadOnly(computerCtx, 'workfile/read')
        actor = (await resolveRepoReadActor(computerCtx)) ?? undefined
      }
      if (!actor)
        throw new RpcError('AuthenticationRequired', 'Authentication is required', undefined, 401)
      const result = await readWorkfileBinary(
        makeHandlerCtx(
          deps,
          requestId,
          computerPrincipal ? { computerPrincipal } : undefined,
          ctx.req.header(CLIENT_IP_HEADER),
          ctx.req.header(REQUEST_ORIGIN_HEADER),
        ),
        value,
        actor,
        {
          signal: ctx.req.raw.signal,
          rangeHeader: ctx.req.header('range'),
        },
      )
      logHttpOut(
        requestId,
        ctx.req.method,
        ctx.req.path,
        binaryStatus(result),
        Date.now() - start,
        result.sizeBytes,
      )
      return binaryResponse(result, requestId, {
        requestedFilename: ctx.req.query('name'),
        download: ctx.req.query('download') === '1',
      })
    } catch (error) {
      const rpcError = publicRpcError(error, requestId, ctx.req.path)
      const body =
        rpcError.data === undefined
          ? { code: rpcError.code, message: rpcError.message }
          : { code: rpcError.code, message: rpcError.message, data: rpcError.data }
      const status = rpcError.httpStatus ?? errorCodeToHttpStatus(rpcError.code)
      const result = jsonResult(body, status, requestId, fileResponseSecurityHeaders)
      logHttpOut(
        requestId,
        ctx.req.method,
        ctx.req.path,
        status,
        Date.now() - start,
        result.bytes,
        result.text,
      )
      return result.response
    }
  })
  /**
   * 探针特例：health 与 liveness 是唯一同时接受 GET 与 POST 的接口，其余第一方接口只有 POST。
   * GET 给容器 HEALTHCHECK、shell 安装器、curl / 浏览器这类发 POST + JSON 麻烦的调用方；
   * POST 是所有接口的统一方法。两个方法走同一份响应，探测结果不可缓存。
   * 不保留旧版本兼容，标准见 docs/http-api.md §7。
   */
  const probeIdentity = {
    ...(buildId ? { buildId } : {}),
    deployment: deployment ?? null,
    serverId: serverId ?? null,
  }
  app.on(['GET', 'POST'], '/api/server/liveness', (ctx) => {
    const start = Date.now()
    const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
    logHttpIn(requestId, ctx.req.method, ctx.req.path, requestBytes(ctx.req.raw))
    const result = jsonResult(livenessHealth(probeIdentity), 200, requestId, {
      'cache-control': 'no-store',
    })
    logHttpOut(requestId, ctx.req.method, ctx.req.path, 200, Date.now() - start, result.bytes)
    return result.response
  })
  app.on(['GET', 'POST'], '/api/server/health', async (ctx) => {
    const start = Date.now()
    const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
    logHttpIn(requestId, ctx.req.method, ctx.req.path, requestBytes(ctx.req.raw))
    const body = await readinessHealth({ deps, source: health, identity: probeIdentity })
    const result = jsonResult(body, 200, requestId, { 'cache-control': 'no-store' })
    logHttpOut(requestId, ctx.req.method, ctx.req.path, 200, Date.now() - start, result.bytes)
    return result.response
  })
  for (const probePath of ['/api/server/health', '/api/server/liveness']) {
    app.all(probePath, (ctx) => {
      const start = Date.now()
      const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
      const result = jsonResult(
        { code: 'MethodNotAllowed', message: 'Method not allowed' },
        405,
        requestId,
      )
      logHttpIn(requestId, ctx.req.method, ctx.req.path, requestBytes(ctx.req.raw))
      logHttpOut(
        requestId,
        ctx.req.method,
        ctx.req.path,
        405,
        Date.now() - start,
        result.bytes,
        result.text,
      )
      return result.response
    })
  }
  app.post('/api/workfile/upload/chunk', async (ctx) => {
    const start = Date.now()
    const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
    const method = 'workfile/upload/chunk'
    const path = ctx.req.path
    let reqBytes = requestBytes(ctx.req.raw)
    let inboundLogged = false
    try {
      const authorization = ctx.req.header('authorization')
      const requestAuth = await authenticateRpcRequest(deps, method, audienceOf(method), {
        ...(authorization === undefined ? {} : { authorization }),
        ...(ctx.req.raw.headers.has('x-beecodeai-caller-session-id')
          ? { callerSession: ctx.req.header('x-beecodeai-caller-session-id') ?? '' }
          : {}),
      })
      if (!ctx.req.header('content-type')?.startsWith('application/octet-stream'))
        throw new RpcError('InvalidParams', '分片上传需要 application/octet-stream')
      const url = new URL(ctx.req.url)
      const rawOffset = url.searchParams.get('offset')
      const body = new Uint8Array(await ctx.req.arrayBuffer())
      reqBytes = body.byteLength
      logHttpIn(requestId, 'POST', path, reqBytes)
      inboundLogged = true
      if (body.byteLength === 0 || body.byteLength > WORKFILE_UPLOAD_CHUNK_MAX_BYTES)
        throw new RpcError(
          body.byteLength === 0 ? 'InvalidParams' : 'PayloadTooLarge',
          '单个分片必须在 1 字节到 8 MiB 之间',
        )
      const handlerCtx = makeHandlerCtx(
        deps,
        requestId,
        requestAuth,
        ctx.req.header(CLIENT_IP_HEADER),
        ctx.req.header(REQUEST_ORIGIN_HEADER),
      )
      const result = await handleWorkfileUploadChunk(handlerCtx, {
        taskId: Number(url.searchParams.get('taskId')),
        workfileRef: url.searchParams.get('workfileRef') ?? '',
        offset: rawOffset === null ? Number.NaN : Number(rawOffset),
        body,
        signal: ctx.req.raw.signal,
      })
      const response = jsonResult(result, 200, requestId)
      logHttpOut(requestId, 'POST', path, 200, Date.now() - start, response.bytes)
      return response.response
    } catch (error) {
      if (!inboundLogged) logHttpIn(requestId, 'POST', path, reqBytes)
      const rpcError = publicRpcError(error, requestId, path)
      const status = rpcError.httpStatus ?? errorCodeToHttpStatus(rpcError.code)
      const response = jsonResult(
        rpcError.data === undefined
          ? { code: rpcError.code, message: rpcError.message }
          : { code: rpcError.code, message: rpcError.message, data: rpcError.data },
        status,
        requestId,
      )
      logHttpOut(requestId, 'POST', path, status, Date.now() - start, response.bytes, response.text)
      return response.response
    }
  })
  app.post('/api/*', async (ctx) => {
    const start = Date.now()
    const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
    const method = ctx.req.path.slice('/api/'.length)
    let requestAuth: Awaited<ReturnType<typeof authenticateRpcRequest>>
    try {
      const authorization = ctx.req.header('authorization')
      const audience = router.audience(method)
      requestAuth = audience
        ? await authenticateRpcRequest(deps, method, audience, {
            ...(authorization === undefined ? {} : { authorization }),
            ...(ctx.req.raw.headers.has('x-beecodeai-caller-session-id')
              ? { callerSession: ctx.req.header('x-beecodeai-caller-session-id') ?? '' }
              : {}),
          })
        : {}
    } catch (error) {
      const rpcError = publicRpcError(error, requestId, ctx.req.path)
      const status = rpcError.httpStatus ?? errorCodeToHttpStatus(rpcError.code)
      const response = jsonResult(
        rpcError.data === undefined
          ? { code: rpcError.code, message: rpcError.message }
          : { code: rpcError.code, message: rpcError.message, data: rpcError.data },
        status,
        requestId,
      )
      logHttpIn(requestId, ctx.req.method, ctx.req.path, requestBytes(ctx.req.raw))
      logHttpOut(
        requestId,
        ctx.req.method,
        ctx.req.path,
        status,
        Date.now() - start,
        response.bytes,
        response.text,
      )
      return response.response
    }
    let params: Record<string, unknown>
    let reqBytes = 0
    try {
      const request = await readJsonRequest(ctx.req.raw)
      params = request.params
      reqBytes = request.reqBytes
    } catch (error) {
      if (error instanceof JsonRequestParseError) reqBytes = error.reqBytes
      const result = jsonResult(
        { code: 'ParseError', message: 'JSON parse failed' },
        400,
        requestId,
      )
      logHttpIn(requestId, ctx.req.method, ctx.req.path, reqBytes)
      logHttpOut(
        requestId,
        ctx.req.method,
        ctx.req.path,
        400,
        Date.now() - start,
        result.bytes,
        result.text,
      )
      return result.response
    }
    logHttpIn(requestId, ctx.req.method, ctx.req.path, reqBytes)
    const handlerCtx = makeHandlerCtx(
      deps,
      requestId,
      requestAuth,
      ctx.req.header(CLIENT_IP_HEADER),
      ctx.req.header(REQUEST_ORIGIN_HEADER),
    )
    try {
      let result: unknown
      // 失败审计：只窄包 dispatch（覆盖 assertRepoReadScope 403 与 handler 失败）；
      // 独立事务、fail-open，绝不改写原有业务错误。
      try {
        result = await router.dispatch(handlerCtx, method, params)
      } catch (error) {
        await recordAuditFailure(handlerCtx, method, params, error)
        throw error
      }
      if (isBinaryResult(result)) {
        logHttpOut(
          requestId,
          ctx.req.method,
          ctx.req.path,
          200,
          Date.now() - start,
          result.sizeBytes,
        )
        return binaryResponse(result, requestId)
      }
      // 程序令牌没有会话（无 signer），但仍要投影作者名与空的 fileAccessPaths。
      if (requestAuth.humanFileSigner || requestAuth.humanPrincipal?.programTokenId !== undefined)
        result = await projectHumanResult(deps, requestAuth.humanFileSigner, method, result)
      const response = jsonResult(
        result,
        200,
        requestId,
        requestAuth.humanPrincipal ? { 'cache-control': 'private, no-store' } : undefined,
      )
      logHttpOut(requestId, ctx.req.method, ctx.req.path, 200, Date.now() - start, response.bytes)
      return response.response
    } catch (error) {
      const rpcError = publicRpcError(error, requestId, ctx.req.path)
      const body =
        rpcError.data === undefined
          ? { code: rpcError.code, message: rpcError.message }
          : { code: rpcError.code, message: rpcError.message, data: rpcError.data }
      const status = rpcError.httpStatus ?? errorCodeToHttpStatus(rpcError.code)
      const response = jsonResult(body, status, requestId)
      logHttpOut(
        requestId,
        ctx.req.method,
        ctx.req.path,
        status,
        Date.now() - start,
        response.bytes,
        response.text,
      )
      return response.response
    }
  })
  const methodNotFound = (path: string) => ({
    code: 'MethodNotFound',
    message: `Method not found: ${path}`,
  })
  app.all('/api/*', (ctx) => {
    const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
    const response = jsonResult(methodNotFound(ctx.req.path), 404, requestId)
    logHttpIn(requestId, ctx.req.method, ctx.req.path, requestBytes(ctx.req.raw))
    logHttpOut(requestId, ctx.req.method, ctx.req.path, 404, 0, response.bytes, response.text)
    return response.response
  })
  if (artifactsRoot) {
    const cacheRoot = resolveArtifactsCacheDir()
    const downloadBaseUrl = async () => {
      if (!cacheRoot) throw new ArtifactsCacheUnavailableError()
      const baseUrl = await resolveArtifactsBaseUrl(deps.db.orm)
      if (baseUrl || !ensureFirstReport) return baseUrl
      await ensureFirstReport()
      return resolveArtifactsBaseUrl(deps.db.orm)
    }
    const currentBuildId = () => listDaemonBuildIds(artifactsRoot!)[0] ?? null
    /** 盘上对象名是 storedFile：镜像目录和缓存目录同一套命名。 */
    const localArtifactPath = (buildId: string, storedFile: string): string | null => {
      const inArtifacts = join(artifactsRoot!, buildId, storedFile)
      if (existsSync(inArtifacts)) return inArtifacts
      if (cacheRoot !== null) {
        const cached = join(cacheRoot, buildId, storedFile)
        if (existsSync(cached)) return cached
      }
      return null
    }
    /** 发送只读文件：.zst 在取原件时已经解压，这里只有「读盘」一条路径。 */
    const sendFile = (filePath: string, range: { start: number; end: number } | null) =>
      Readable.toWeb(
        range
          ? createReadStream(filePath, { start: range.start, end: range.end })
          : createReadStream(filePath, { highWaterMark: 64 * 1024 }),
      )
    app.use('/dl/*', async (ctx) => {
      const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
      const notFound = () =>
        ctx.json({ code: 'NotFound', message: 'Not found' }, 404, { 'x-request-id': requestId })
      const fail = (error: unknown) => {
        if (error instanceof ArtifactsUnavailableError) {
          return ctx.json(
            {
              code: 'ArtifactsUnavailable',
              message: '制品下载不可用：尚未获取云端下发的制品地址',
            },
            503,
            { 'x-request-id': requestId },
          )
        }
        if (error instanceof ArtifactsCacheUnavailableError) {
          return ctx.json(
            {
              code: 'ArtifactsCacheUnavailable',
              message: '制品下载不可用：未配置制品缓存目录',
            },
            503,
            { 'x-request-id': requestId },
          )
        }
        const message =
          error instanceof ArtifactFetchError ? error.message : '安装包下载失败，请稍后重试'
        return ctx.json({ code: 'ArtifactFetchFailed', message }, 502, {
          'x-request-id': requestId,
        })
      }
      const match = /^\/dl\/([^/]+)\/([^/]+)$/.exec(ctx.req.path)
      const buildId = currentBuildId()
      if (!match || buildId === null || match[1] !== buildId) return notFound()
      const method = ctx.req.method
      if (method !== 'GET' && method !== 'HEAD') return notFound()
      // 清单本身不是 file 条目：官方发布和验收脚本都直接读它，原样返回。
      if (match[2] === 'metadata.json') {
        const metadataPath = join(artifactsRoot, buildId, 'metadata.json')
        if (!existsSync(metadataPath)) return notFound()
        const content = readFileSync(metadataPath)
        const headers = {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(content.length),
          'x-request-id': requestId,
        }
        return method === 'HEAD'
          ? new Response(null, { headers })
          : new Response(content, { headers })
      }
      const metadata = readDaemonArtifactMetadata(artifactsRoot, buildId)
      const entry = metadata?.files.find((candidate) => candidate.file === match[2])
      if (!entry) return notFound()

      const total = entry.size
      const range = parseByteRange(ctx.req.header('range'), total)
      if (range === 'invalid') {
        return new Response(null, {
          status: 416,
          headers: { 'content-range': `bytes */${total}`, 'x-request-id': requestId },
        })
      }
      const headers: Record<string, string> = {
        'content-type': 'application/octet-stream',
        'content-length': String(range ? range.end - range.start + 1 : total),
        'accept-ranges': 'bytes',
        'x-request-id': requestId,
        ...fileResponseSecurityHeaders,
      }
      if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${total}`
      const displayName = resolveArtifactDisplayName(artifactsRoot, ctx.req.path)
      if (displayName) headers['content-disposition'] = contentDisposition(displayName, true)
      if (method === 'HEAD') {
        // HEAD 不解压、不下载：清单里有这一条就按清单回原件长度，本地有没有压缩件都一样。
        // 断点续传、下载器预检都先发 HEAD，未缓存的包不能报 404，否则客户端会当成没有这个包。
        return new Response(null, { status: range ? 206 : 200, headers })
      }

      try {
        let filePath: string | null
        if (entry.storedFile.endsWith('.zst')) {
          // .zst 一律走「首次解压一次、之后读原件」；本地都在时不需要云端基址，不查库。
          const localStored = localArtifactPath(buildId, entry.storedFile)
          const baseUrl =
            localStored === null && localArtifactPath(buildId, entry.file) === null
              ? await downloadBaseUrl()
              : null
          filePath = await ensureArtifactOriginal({
            artifactsRoot,
            buildId,
            file: entry.file,
            storedFile: entry.storedFile,
            sha256: entry.sha256,
            size: entry.size,
            storedSha256: entry.storedSha256,
            storedSize: entry.storedSize,
            baseUrl,
          })
        } else {
          // ZIP、nupkg、APK 本身就是可发送字节，直发。
          filePath = localArtifactPath(buildId, entry.storedFile)
          if (filePath === null) {
            filePath = await ensureArtifactFile({
              artifactsRoot,
              buildId,
              storedFile: entry.storedFile,
              storedSha256: entry.storedSha256,
              storedSize: entry.storedSize,
              baseUrl: await downloadBaseUrl(),
            })
          }
        }
        if (filePath === null) return notFound()
        return new Response(sendFile(filePath, range), {
          status: range ? 206 : 200,
          headers,
        })
      } catch (error) {
        return fail(error)
      }
    })
  }
  // daemon 安装引导：/install.sh 与 /install.ps1 由 Server 按最新制品与部署代号现场生成，
  // 不带 /dl 前缀（制品仍走 /dl/<buildId>）。显式路由先于静态/SPA 回落注册，带扩展名也不会命中 SPA 回退。
  const installBootstrap = (
    format: 'posix' | 'windows',
    requestOrigin: string | undefined,
  ): Response => {
    const noArtifact = '艺爪编程 install bootstrap unavailable: no daemon artifact'
    const unavailable = (status: number, body: string) =>
      new Response(body, {
        status,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      })
    if (!artifactsRoot) return unavailable(404, noArtifact)
    const buildId = listDaemonBuildIds(artifactsRoot)[0] ?? null
    if (!buildId) return unavailable(404, noArtifact)
    const metadata = readDaemonArtifactMetadata(artifactsRoot, buildId)
    if (!metadata) return unavailable(404, noArtifact)
    const normalizedDeployment = deployment?.trim() ?? ''
    if (!DEPLOYMENT_CODE_PATTERN.test(normalizedDeployment))
      return unavailable(
        503,
        '艺爪编程 install bootstrap unavailable: deployment is not configured',
      )
    const serverUrl = new URL(resolveInstallOrigin(requestOrigin, deps.internalUrl, deps.publicUrl))
      .origin
    const script =
      format === 'posix'
        ? buildPosixInstallBootstrap({
            serverUrl,
            buildId,
            deployment: normalizedDeployment,
            metadata,
          })
        : buildWindowsInstallBootstrap({
            serverUrl,
            buildId,
            deployment: normalizedDeployment,
            metadata,
          })
    return script === null ? unavailable(404, noArtifact) : unavailable(200, script)
  }
  app.get('/install.sh', (ctx) => installBootstrap('posix', ctx.req.header(REQUEST_ORIGIN_HEADER)))
  app.get('/install.ps1', (ctx) =>
    installBootstrap('windows', ctx.req.header(REQUEST_ORIGIN_HEADER)),
  )
  if (webRoot) {
    const withStaticCache = (response: Response, path: string) => {
      const headers = new Headers(response.headers)
      const immutableAsset = /^\/assets\/.+-[A-Za-z0-9_-]{8,}\.[^/]+$/.test(path)
      headers.set(
        'Cache-Control',
        immutableAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
      )
      return new Response(response.body, { status: response.status, headers })
    }
    // 运行期标题注入：启动时读一次 index.html 替换 <title>，结果常驻内存，
    // 首页 /、/index.html 与 SPA 回退统一返回注入版，assets 等静态文件不受影响。
    const injectedIndexHtml = (() => {
      try {
        const indexHtml = readFileSync(join(webRoot, 'index.html'), 'utf8')
        const injected = injectWebTitle(indexHtml, deploymentDisplayTitle(deployment))
        return injected === indexHtml ? null : injected
      } catch {
        return null
      }
    })()
    const injectedIndexResponse = (method: string): Response =>
      new Response(method === 'HEAD' ? null : injectedIndexHtml, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
      })
    if (injectedIndexHtml !== null) {
      app.use('*', async (ctx, next) => {
        const path = ctx.req.path
        if (path !== '/' && path !== '/index.html') return next()
        if (ctx.req.method !== 'GET' && ctx.req.method !== 'HEAD') return next()
        return injectedIndexResponse(ctx.req.method)
      })
    }
    const staticFiles = serveStatic({ root: webRoot })
    app.use('*', async (ctx, next) => {
      if (ctx.req.method !== 'GET' && ctx.req.method !== 'HEAD') return next()
      const response = (await staticFiles(ctx, next)) ?? ctx.res
      return response.status < 400 ? withStaticCache(response, ctx.req.path) : response
    })
    const spaIndex = serveStatic({ root: webRoot, path: 'index.html' })
    app.use('*', async (ctx, next) => {
      const path = ctx.req.path
      const pageNavigation =
        (ctx.req.method === 'GET' || ctx.req.method === 'HEAD') &&
        ctx.req.header('accept')?.includes('text/html') &&
        ctx.req.header('upgrade') === undefined &&
        !path.startsWith('/api/') &&
        !/\.[^/]+$/.test(path)
      if (!pageNavigation) return next()
      if (injectedIndexHtml !== null) return injectedIndexResponse(ctx.req.method)
      const response = (await spaIndex(ctx, next)) ?? ctx.res
      return response.status < 400 ? withStaticCache(response, 'index.html') : response
    })
  }
  app.notFound((ctx) => {
    const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
    const response = jsonResult(methodNotFound(ctx.req.path), 404, requestId)
    logHttpIn(requestId, ctx.req.method, ctx.req.path, requestBytes(ctx.req.raw))
    logHttpOut(requestId, ctx.req.method, ctx.req.path, 404, 0, response.bytes, response.text)
    return response.response
  })
  return app
}
