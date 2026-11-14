/**
 * model-performance/schema — 独立性能库的 DDL。
 *
 * 独立 SQLite 文件（model-performance<envSuffix>.db），不进主业务库、不参与
 * drizzle migration；用 CREATE TABLE IF NOT EXISTS 自举。
 */

export const PERFORMANCE_TABLE_DDL = /* sql */ `
CREATE TABLE IF NOT EXISTS performance_records (
  id                     INTEGER PRIMARY KEY,   -- 本地自增主键
  startedAt              INTEGER NOT NULL,
  sessionId              INTEGER NOT NULL,
  taskId                 INTEGER,
  agentId                INTEGER,
  runtimeType            TEXT NOT NULL,
  providerId             INTEGER,
  modelApi               TEXT,                  -- 配置协议 anthropic.messages|openai.chat|openai.responses
  requestedModel         TEXT,
  responseModel          TEXT,
  endpointClass          TEXT NOT NULL,         -- 实际协议 anthropic.messages|openai.chat|openai.responses|other
  isStream               INTEGER,               -- 1/0/null
  upstreamHeadersMs      INTEGER,
  firstBodyByteMs        INTEGER,
  firstModelEventMs      INTEGER,
  firstOutputEventMs     INTEGER,     -- 首个可见输出（不含 thinking）
  generationMs           INTEGER,
  totalMs                INTEGER,
  streamGapMaxMs         INTEGER,
  outcome                TEXT NOT NULL,         -- completed|httpError|networkError|timeout|cancelled|streamError|contentFilter
  httpStatus             INTEGER,
  errorClass             TEXT,
  inputTokens            INTEGER,
  outputTokens           INTEGER,
  cacheReadTokens        INTEGER,
  cacheWriteTokens       INTEGER,
  reasoningTokens        INTEGER,
  visibleOutputBytes     INTEGER NOT NULL DEFAULT 0, -- 可见输出 UTF-8 字节
  requestBodySentMs      INTEGER,     -- 请求体交给 fetch 的时间（本地发出下限）
  requestBytes           INTEGER NOT NULL DEFAULT 0,
  responseBytes          INTEGER NOT NULL DEFAULT 0,
  requestHeaderBytes     INTEGER NOT NULL DEFAULT 0,
  responseHeaderBytes    INTEGER NOT NULL DEFAULT 0,
  responseCompression    TEXT NOT NULL DEFAULT 'none',
  proxyMode              TEXT NOT NULL DEFAULT 'unknown',
  proxySource            TEXT,
  requestPath            TEXT,                  -- 去 token 的 upstream pathname；不含 query/host；≤200；仅诊断
  upstreamRequestId      TEXT,
  timezone               TEXT NOT NULL
);
`

export const PERFORMANCE_INDEXES_DDL = /* sql */ `
CREATE INDEX IF NOT EXISTS idx_performance_startedAt ON performance_records(startedAt);
CREATE INDEX IF NOT EXISTS idx_performance_taskId ON performance_records(taskId, startedAt);
CREATE INDEX IF NOT EXISTS idx_performance_sessionId ON performance_records(sessionId, startedAt);
CREATE INDEX IF NOT EXISTS idx_performance_model ON performance_records(providerId, requestedModel, startedAt);
CREATE INDEX IF NOT EXISTS idx_performance_runtime ON performance_records(runtimeType, startedAt);
`

export const PERFORMANCE_WAL_PRAGMAS = /* sql */ `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
`
