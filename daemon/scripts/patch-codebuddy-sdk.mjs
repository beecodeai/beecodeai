import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Temporary authentication lifecycle patch for @tencent-ai/agent-sdk@0.3.250.
 *
 * The public authenticate API declares a five-minute timeout, but the published
 * implementation does not pass it to the process transport. It also exposes no
 * cancellation signal, so callers cannot close the official CLI after a user
 * cancels an OAuth attempt. Logout has the same cancellation gap. Keep
 * exact-version and source-anchor checks fail-closed; remove this patch after
 * the official SDK supports these behaviors and the real OAuth regression
 * passes without it.
 */
const EXPECTED_VERSION = '0.3.250'
const DESTRUCTURE_ANCHOR = `const { environment, endpoint, methodId = 'external', onAuthUrl, timeout = 300000, pathToCodebuddyCode, env, executable, executableArgs, } = options;`
const DESTRUCTURE_REPLACEMENT = `const { environment, endpoint, methodId = 'external', onAuthUrl, timeout = 300000, pathToCodebuddyCode, env, executable, executableArgs, signal, } = options;`
const TRANSPORT_ANCHOR = `${DESTRUCTURE_REPLACEMENT}
    const transport = (0, transport_1.createTransport)({
        executablePath: pathToCodebuddyCode,
        executable,
        executableArgs,
        env,
    });`
const TRANSPORT_REPLACEMENT = `${DESTRUCTURE_REPLACEMENT}
    const transport = (0, transport_1.createTransport)({
        executablePath: pathToCodebuddyCode,
        executable,
        executableArgs,
        env,
        requestTimeoutMs: timeout,
    });`
const INITIALIZE_ANCHOR = `    transport.start();
    // Send initialize request with environment info and check if already authenticated
    const initResponse = await transport.sendControlRequest({
        subtype: 'initialize',
        environment,
        endpoint,
    });`
const INITIALIZE_REPLACEMENT = `    transport.start();
    if (signal?.aborted) {
        transport.close();
        throw new errors_1.AuthenticationError('cancelled', 'Authentication cancelled');
    }
    let rejectInitializationAbort;
    const initializationAbort = new Promise((_, reject) => {
        rejectInitializationAbort = reject;
    });
    const onInitializationAbort = () => {
        transport.close();
        rejectInitializationAbort(new errors_1.AuthenticationError('cancelled', 'Authentication cancelled'));
    };
    signal?.addEventListener('abort', onInitializationAbort, { once: true });
    // Send initialize request with environment info and check if already authenticated
    let initResponse;
    try {
        initResponse = await Promise.race([
            transport.sendControlRequest({
                subtype: 'initialize',
                environment,
                endpoint,
            }),
            initializationAbort,
        ]);
    }
    finally {
        signal?.removeEventListener('abort', onInitializationAbort);
    }`
const CLEANUP_ANCHOR = `            authResultCallback = undefined;
            transport.close();`
const CLEANUP_REPLACEMENT = `            authResultCallback = undefined;
            signal?.removeEventListener('abort', onAbort);
            transport.close();`
const HANDLER_ANCHOR = `        // Set up callback handlers
        authUrlCallback = async (authState) => {`
const HANDLER_REPLACEMENT = `        const onAbort = () => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            reject(new errors_1.AuthenticationError('cancelled', 'Authentication cancelled'));
        };
        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        // Set up callback handlers
        authUrlCallback = async (authState) => {`
const LOGOUT_DESTRUCTURE_ANCHOR = `const { environment, endpoint, pathToCodebuddyCode, env, executable, executableArgs } = options;`
const LOGOUT_DESTRUCTURE_REPLACEMENT = `const { environment, endpoint, pathToCodebuddyCode, env, executable, executableArgs, timeout = 15000, signal } = options;`
const LOGOUT_TRANSPORT_ANCHOR = `${LOGOUT_DESTRUCTURE_REPLACEMENT}
    const transport = (0, transport_1.createTransport)({
        executablePath: pathToCodebuddyCode,
        executable,
        executableArgs,
        env,
    });`
const LOGOUT_TRANSPORT_REPLACEMENT = `${LOGOUT_DESTRUCTURE_REPLACEMENT}
    const transport = (0, transport_1.createTransport)({
        executablePath: pathToCodebuddyCode,
        executable,
        executableArgs,
        env,
        requestTimeoutMs: timeout,
    });`
const LOGOUT_REQUEST_ANCHOR = `    transport.start();
    try {
        await transport.sendControlRequest({
            subtype: 'logout',
            environment,
            endpoint,
        });
    }
    finally {
        transport.close();
    }`
const LOGOUT_REQUEST_REPLACEMENT = `    transport.start();
    if (signal?.aborted) {
        transport.close();
        throw new errors_1.AuthenticationError('cancelled', 'Authentication cancelled');
    }
    let rejectLogoutAbort;
    const logoutAbort = new Promise((_, reject) => {
        rejectLogoutAbort = reject;
    });
    const onLogoutAbort = () => {
        transport.close();
        rejectLogoutAbort(new errors_1.AuthenticationError('cancelled', 'Authentication cancelled'));
    };
    signal?.addEventListener('abort', onLogoutAbort, { once: true });
    try {
        await Promise.race([
            transport.sendControlRequest({
                subtype: 'logout',
                environment,
                endpoint,
            }),
            logoutAbort,
        ]);
    }
    finally {
        signal?.removeEventListener('abort', onLogoutAbort);
        transport.close();
    }`
const TYPES_ANCHOR = `export interface AuthenticateOptions extends AuthenticateParams {
    /** Path to codebuddy-code executable */
    pathToCodebuddyCode?: string;
    /** Environment variables */
    env?: Record<string, string>;
    /** JavaScript runtime (well-known name or absolute path to a runtime binary) */
    executable?: RuntimeExecutable;`
const TYPES_REPLACEMENT = `export interface AuthenticateOptions extends AuthenticateParams {
    /** Path to codebuddy-code executable */
    pathToCodebuddyCode?: string;
    /** Environment variables */
    env?: Record<string, string>;
    /** Cancels the authentication attempt and closes the CLI transport. */
    signal?: AbortSignal;
    /** JavaScript runtime (well-known name or absolute path to a runtime binary) */
    executable?: RuntimeExecutable;`
const LOGOUT_TYPES_ANCHOR = `export interface LogoutOptions {
    /** Predefined environment (mutually exclusive with endpoint) */
    environment?: AuthEnvironment;
    /** Custom endpoint URL for selfhosted environment (mutually exclusive with environment) */
    endpoint?: string;
    /** Path to codebuddy-code executable */
    pathToCodebuddyCode?: string;
    /** Environment variables */
    env?: Record<string, string>;
    /** JavaScript runtime (well-known name or absolute path to a runtime binary) */
    executable?: RuntimeExecutable;
    /** Arguments to pass to the runtime */
    executableArgs?: string[];
}`
const LOGOUT_TYPES_REPLACEMENT = `export interface LogoutOptions {
    /** Predefined environment (mutually exclusive with endpoint) */
    environment?: AuthEnvironment;
    /** Custom endpoint URL for selfhosted environment (mutually exclusive with environment) */
    endpoint?: string;
    /** Path to codebuddy-code executable */
    pathToCodebuddyCode?: string;
    /** Environment variables */
    env?: Record<string, string>;
    /** JavaScript runtime (well-known name or absolute path to a runtime binary) */
    executable?: RuntimeExecutable;
    /** Arguments to pass to the runtime */
    executableArgs?: string[];
    /** Maximum time to wait for the logout control request. */
    timeout?: number;
    /** Cancels logout and closes the CLI transport. */
    signal?: AbortSignal;
}`

const daemonDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const sdkDir = join(daemonDir, 'node_modules', '@tencent-ai', 'agent-sdk')
const packageJson = JSON.parse(await readFile(join(sdkDir, 'package.json'), 'utf8'))

if (packageJson.version !== EXPECTED_VERSION) {
  throw new Error(
    `Unsupported @tencent-ai/agent-sdk version ${packageJson.version}; expected ${EXPECTED_VERSION}`,
  )
}

const authPath = join(sdkDir, 'lib', 'auth.js')
let authSource = await readFile(authPath, 'utf8')
authSource = replaceOnce(
  authSource,
  DESTRUCTURE_ANCHOR,
  DESTRUCTURE_REPLACEMENT,
  'authenticate option destructuring',
)
authSource = replaceOnce(authSource, TRANSPORT_ANCHOR, TRANSPORT_REPLACEMENT, 'transport timeout')
authSource = replaceOnce(
  authSource,
  INITIALIZE_ANCHOR,
  INITIALIZE_REPLACEMENT,
  'initialize cancellation',
)
authSource = replaceOnce(authSource, CLEANUP_ANCHOR, CLEANUP_REPLACEMENT, 'abort cleanup')
authSource = replaceOnce(authSource, HANDLER_ANCHOR, HANDLER_REPLACEMENT, 'abort handler')
authSource = replaceOnce(
  authSource,
  LOGOUT_DESTRUCTURE_ANCHOR,
  LOGOUT_DESTRUCTURE_REPLACEMENT,
  'logout option destructuring',
)
authSource = replaceOnce(
  authSource,
  LOGOUT_TRANSPORT_ANCHOR,
  LOGOUT_TRANSPORT_REPLACEMENT,
  'logout transport timeout',
)
authSource = replaceOnce(
  authSource,
  LOGOUT_REQUEST_ANCHOR,
  LOGOUT_REQUEST_REPLACEMENT,
  'logout cancellation',
)
await writeFile(authPath, authSource)

const typesPath = join(sdkDir, 'lib', 'auth.d.ts')
let typesSource = await readFile(typesPath, 'utf8')
typesSource = replaceOnce(typesSource, TYPES_ANCHOR, TYPES_REPLACEMENT, 'signal type')
typesSource = replaceOnce(
  typesSource,
  LOGOUT_TYPES_ANCHOR,
  LOGOUT_TYPES_REPLACEMENT,
  'logout timeout type',
)
await writeFile(typesPath, typesSource)

function replaceOnce(source, anchor, replacement, label) {
  if (source.includes(replacement)) return source
  const occurrences = source.split(anchor).length - 1
  if (occurrences !== 1) {
    throw new Error(
      `Cannot patch @tencent-ai/agent-sdk ${label}: expected one anchor, found ${occurrences}`,
    )
  }
  return source.replace(anchor, replacement)
}
