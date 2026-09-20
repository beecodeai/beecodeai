/**
 * observation/schema — 独立观测库的 DDL。
 *
 * 独立 SQLite 文件（model-observations<envSuffix>.db），不进入主业务库的
 * fail-closed 归属校验，也不使用 drizzle migration；用 CREATE TABLE IF NOT EXISTS 自举。
 */

export const OBSERVATIONS_TABLE_DDL = /* sql */ `
CREATE TABLE IF NOT EXISTS observations (
  observationId          TEXT PRIMARY KEY,
  startedAt              INTEGER NOT NULL,
  sessionId              INTEGER NOT NULL,
  taskId                 INTEGER,
  agentId                INTEGER,
  runtimeType            TEXT NOT NULL,
  providerId             INTEGER,
  modelApi               TEXT,
  requestedModel         TEXT,
  responseModel          TEXT,
  endpointClass          TEXT NOT NULL,
  isStream               INTEGER,
  upstreamHeadersMs      INTEGER,
  firstBodyByteMs        INTEGER,
  firstModelEventMs      INTEGER,
  generationMs           INTEGER,
  totalMs                INTEGER,
  streamGapMaxMs         INTEGER,
  outcome                TEXT NOT NULL,
  httpStatus             INTEGER,
  errorClass             TEXT,
  inputTokens            INTEGER,
  outputTokens           INTEGER,
  cacheReadTokens        INTEGER,
  cacheWriteTokens       INTEGER,
  reasoningTokens        INTEGER,
  requestBytes           INTEGER NOT NULL DEFAULT 0,
  responseBytes          INTEGER NOT NULL DEFAULT 0,
  requestHeaderBytes     INTEGER NOT NULL DEFAULT 0,
  responseHeaderBytes    INTEGER NOT NULL DEFAULT 0,
  responseCompression    TEXT NOT NULL DEFAULT 'none',
  proxyMode              TEXT NOT NULL DEFAULT 'unknown',
  proxySource            TEXT,
  attemptIndex           INTEGER,
  upstreamRequestId      TEXT,
  timezone               TEXT NOT NULL
);
`

export const OBSERVATIONS_INDEXES_DDL = /* sql */ `
CREATE INDEX IF NOT EXISTS idx_observations_startedAt ON observations(startedAt);
CREATE INDEX IF NOT EXISTS idx_observations_taskId ON observations(taskId, startedAt);
CREATE INDEX IF NOT EXISTS idx_observations_sessionId ON observations(sessionId, startedAt);
CREATE INDEX IF NOT EXISTS idx_observations_model ON observations(providerId, requestedModel, startedAt);
CREATE INDEX IF NOT EXISTS idx_observations_runtime ON observations(runtimeType, startedAt);
`

export const OBSERVATIONS_WAL_PRAGMAS = /* sql */ `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
`
