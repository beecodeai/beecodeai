/**
 * memory-service — daemon 内存监控
 *
 * 全系统进程扫描 + cwd 匹配 + parentPid 建树归属。
 *
 * 纯逻辑层（matchSessionWorkdir / classifyProcess / buildMemoryReport）可单测；
 * 系统调用层（collectProcessesLinux）在 Linux 上读 /proc，非 Linux 降级。
 */

import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { freemem, totalmem } from 'node:os'

// ============================================================================
// Types
// ============================================================================

export interface ProcessInfo {
  pid: number
  ppid: number
  rss: number
  cwd: string
  cmdline: string
}

export interface SessionInfo {
  sessionId: string
  agentId: string
  taskId: string
  workdir: string
  runtimeType: string
}

export interface WorkdirEntry {
  workdir: string
  session_ids: string[]
  rss_bytes: number
  process_count: number
}

export interface UnattributedEntry {
  rss_bytes: number
  process_count: number
  note: string
}

export interface SessionMemoryEntry {
  session_id: string
  task_id: string
  agent_id: string
  runtime_type: string
  workdir: string
  rss_bytes: number
  process_count: number
  task_title?: string
  agent_display_name?: string
}

export interface MemoryReport {
  platform: string
  daemon: {
    pid: number
    rss_bytes: number
    heap_used: number
    heap_total: number
    external: number
    array_buffers: number
  }
  system: {
    total_bytes: number
    free_bytes: number
    used_bytes: number
  }
  sessions: SessionMemoryEntry[]
  unattributed: UnattributedEntry
}

export interface DaemonMemoryData {
  sessions: SessionInfo[]
  report: MemoryReport
}

// ============================================================================
// 系统调用层 — 跨平台降级
// ============================================================================

const PAGE_SIZE = 4096
const isLinux = process.platform === 'linux'

/**
 * 通过 comm 文件名快速判断是否是候选进程（避免对全系统进程读 cmdline）。
 */
const CANDIDATE_COMMS = new Set([
  'node',
  'claude',
  'codex',
  'opencode',
  'bash',
  'sh',
  'npm',
  'vitest',
])

/** 收集全系统进程信息（Linux only；非 Linux 返回空） */
export function collectProcessesLinux(): ProcessInfo[] {
  if (!isLinux) return []

  const pids: number[] = []
  try {
    const entries = readdirSync('/proc')
    for (const e of entries) {
      const n = Number(e)
      if (Number.isInteger(n) && n > 0) pids.push(n)
    }
  } catch {
    return []
  }

  // 第一遍：全量读 stat + statm（pid/ppid/rss），同时标记候选进程
  const ppidMap = new Map<number, number>()
  const rssMap = new Map<number, number>()
  const candidatePids = new Set<number>()

  for (const pid of pids) {
    try {
      const statRaw = readFileSync(`/proc/${pid}/stat`, 'utf-8')

      // stat 格式: pid (comm) state ppid ...
      const closeParen = statRaw.lastIndexOf(')')
      if (closeParen === -1) continue

      const afterComm = statRaw.slice(closeParen + 2) // skip ") "
      const fields = afterComm.split(' ')
      const ppid = Number(fields[1])
      if (!Number.isInteger(ppid)) continue
      ppidMap.set(pid, ppid)

      // 读 RSS（statm 的第二列 = resident pages）
      try {
        const statmRaw = readFileSync(`/proc/${pid}/statm`, 'utf-8')
        const residentPages = Number(statmRaw.split(' ')[1]) || 0
        rssMap.set(pid, residentPages * PAGE_SIZE)
      } catch {
        // statm 不可读 → RSS 记为 0
        rssMap.set(pid, 0)
      }

      // 候选过滤：只对候选进程读 cwd（性能关键步骤）
      try {
        const comm = readFileSync(`/proc/${pid}/comm`, 'utf-8').trim()
        if (CANDIDATE_COMMS.has(comm)) {
          candidatePids.add(pid)
        }
      } catch {
        // comm 读取失败 → 跳过
      }
    } catch {
      // stat 读取失败 → 跳过
    }
  }

  // 第二遍：全量输出进程（含非候选，ppid 传播需要它们），仅候选进程读 cwd
  const processes: ProcessInfo[] = []
  for (const pid of ppidMap.keys()) {
    const ppid = ppidMap.get(pid) ?? 0
    const rss = rssMap.get(pid) ?? 0

    let cwd = ''
    if (candidatePids.has(pid)) {
      try {
        cwd = readlinkSync(`/proc/${pid}/cwd`)
      } catch {
        // cwd 不可读
      }
    }

    let cmdline = ''
    if (candidatePids.has(pid)) {
      try {
        cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf-8').replace(/\0/g, ' ').trim()
      } catch {
        // cmdline 不可读
      }
    }

    processes.push({ pid, ppid, rss, cwd, cmdline })
  }

  return processes
}

// ============================================================================
// 纯逻辑层 — cwd 匹配 / 进程分类 / 归属聚合
// ============================================================================

/**
 * cwd 前缀匹配 session workdir。
 *
 * 规则：cwd === workdir 或 cwd 以 workdir/ 开头（子目录 worker）。
 * 多个 session 共享同一 workdir 时只返回第一个匹配。
 */
export function matchSessionWorkdir(
  cwd: string,
  sessions: readonly SessionInfo[],
): SessionInfo | undefined {
  if (!cwd || cwd === '/') return undefined

  let best: SessionInfo | undefined
  let bestLen = 0

  for (const s of sessions) {
    const w = s.workdir
    if (!w) continue
    if (cwd === w || cwd.startsWith(`${w}/`)) {
      if (w.length > bestLen) {
        best = s
        bestLen = w.length
      }
    }
  }
  return best
}

export interface ProcessClassification {
  runtime?: string
  isServer: boolean
}

/**
 * 根据 cmdline 分类进程（识别 runtime 类型 + 是否共享 server）。
 *
 * TODO: 当前仅测试使用，计划在 workdir 匹配失败时用 runtime 类型做二次归属。
 * 例如 opencode server 的 cwd 是 daemon 目录，可据此链接到 opencode session。
 */
export function classifyProcess(p: ProcessInfo): ProcessClassification {
  const cmd = p.cmdline.toLowerCase()

  // OpenCode server: cmdline 含 "opencode" + "serve"
  if (cmd.includes('opencode') && cmd.includes('serve')) {
    return { runtime: 'opencode', isServer: true }
  }

  if (cmd.includes('claude') && !cmd.includes('opencode')) {
    return { runtime: 'claude', isServer: false }
  }

  if (cmd.includes('codex')) {
    return { runtime: 'codex', isServer: false }
  }

  return { isServer: false }
}

/**
 * 从进程列表 + session 列表构建内存报告（纯逻辑，可单测）。
 *
 * 两步归属：
 * 1. cwd 前缀匹配 → 直接归属到 session
 * 2. ppid 传播 → 未归属子进程继承父进程的归属
 */
export function buildMemoryReport(
  sessions: readonly SessionInfo[],
  processes: readonly ProcessInfo[],
): { workdirs: WorkdirEntry[]; unattributed: UnattributedEntry } {
  // ppid → children 索引
  const childrenMap = new Map<number, ProcessInfo[]>()
  for (const p of processes) {
    const list = childrenMap.get(p.ppid) || []
    list.push(p)
    childrenMap.set(p.ppid, list)
  }

  // Step 1: cwd 匹配归属
  const pidToSessionId = new Map<number, string>()
  const pidToSession = new Map<number, SessionInfo>()

  for (const p of processes) {
    const matched = matchSessionWorkdir(p.cwd, sessions)
    if (matched) {
      pidToSessionId.set(p.pid, matched.sessionId)
      pidToSession.set(p.pid, matched)
    }
  }

  // Step 2: ppid 传播 — DFS 遍历进程树，子进程继承父进程归属
  const processed = new Set<number>()
  function propagate(
    pid: number,
    sessionId: string | undefined,
    session: SessionInfo | undefined,
  ): void {
    if (processed.has(pid)) return
    processed.add(pid)

    if (sessionId) {
      pidToSessionId.set(pid, sessionId)
      if (session) pidToSession.set(pid, session)
    }

    const children = childrenMap.get(pid) || []
    for (const child of children) {
      propagate(child.pid, sessionId ?? pidToSessionId.get(pid), session ?? pidToSession.get(pid))
    }
  }

  // 从所有根节点（ppid 不在进程列表中的进程）开始传播
  const allPids = new Set(processes.map((p) => p.pid))
  for (const p of processes) {
    if (!allPids.has(p.ppid)) {
      propagate(p.pid, pidToSessionId.get(p.pid), pidToSession.get(p.pid))
    }
  }

  // 预建 workdir → sessions 的索引（一个 workdir 可能对应多个 session）
  const workdirToSessions = new Map<string, SessionInfo[]>()
  for (const s of sessions) {
    if (!s.workdir) continue
    const list = workdirToSessions.get(s.workdir) || []
    list.push(s)
    workdirToSessions.set(s.workdir, list)
  }

  // 聚合：按 workdir 分组累加
  const workdirMap = new Map<string, { sessionIds: Set<string>; rss: number; count: number }>()
  const unattributedRss = { rss: 0, count: 0 }

  for (const p of processes) {
    const sid = pidToSessionId.get(p.pid)
    const s = pidToSession.get(p.pid)

    if (sid && s) {
      const key = s.workdir
      let entry = workdirMap.get(key)
      if (!entry) {
        entry = { sessionIds: new Set(), rss: 0, count: 0 }
        workdirMap.set(key, entry)
      }
      // 包含该 workdir 下的所有 session
      const allSessions = workdirToSessions.get(key) || []
      for (const ws of allSessions) {
        entry.sessionIds.add(ws.sessionId)
      }
      entry.rss += p.rss
      entry.count++
    } else {
      unattributedRss.rss += p.rss
      unattributedRss.count++
    }
  }

  // 转换为数组，按 RSS 降序排列
  const workdirs: WorkdirEntry[] = [...workdirMap.entries()]
    .map(([workdir, e]) => ({
      workdir,
      session_ids: [...e.sessionIds],
      rss_bytes: e.rss,
      process_count: e.count,
    }))
    .sort((a, b) => b.rss_bytes - a.rss_bytes)

  return {
    workdirs,
    unattributed: {
      rss_bytes: unattributedRss.rss,
      process_count: unattributedRss.count,
      note: '含 opencode 共享 HTTP server、未关联 workdir 的系统进程等',
    },
  }
}

// ============================================================================
// 入口 — 构建完整 MemoryReport
// ============================================================================

/** 构建完整内存报告（供 daemon/memory handler 调用） */
export function getMemoryReport(sessions: SessionInfo[]): MemoryReport {
  const processes = collectProcessesLinux()

  const memUsage = process.memoryUsage()
  const daemon = {
    pid: process.pid,
    rss_bytes: memUsage.rss,
    heap_used: memUsage.heapUsed,
    heap_total: memUsage.heapTotal,
    external: memUsage.external,
    array_buffers: memUsage.arrayBuffers,
  }

  const total = totalmem()
  const free = freemem()

  const { workdirs, unattributed } = buildMemoryReport(sessions, processes)

  const sessionById = new Map<string, SessionInfo>()
  for (const s of sessions) sessionById.set(s.sessionId, s)

  // 展开 workdir 条目 → per-session 条目（同一 workdir 的 session 共享 RSS）
  const sessionEntries: SessionMemoryEntry[] = []
  for (const w of workdirs) {
    for (const sid of w.session_ids) {
      const info = sessionById.get(sid)
      sessionEntries.push({
        session_id: sid,
        task_id: info?.taskId ?? '',
        agent_id: info?.agentId ?? '',
        runtime_type: info?.runtimeType ?? '',
        workdir: w.workdir,
        rss_bytes: w.rss_bytes,
        process_count: w.process_count,
      })
    }
  }

  return {
    platform: process.platform,
    daemon,
    system: {
      total_bytes: total,
      free_bytes: free,
      used_bytes: total - free,
    },
    sessions: sessionEntries,
    unattributed,
  }
}

/**
 * 从 DB sessions + registry data 构建 SessionInfo 列表。
 *
 * 输入：活跃的 session 列表（含 workdir / runtime_type）。
 * 输出：SessionInfo[] 供 memory-service 使用。
 */
export function buildSessionInfoList(
  dbSessions: {
    id: string
    task_id: string
    agent_id: string
    workdir: string
    runtime_type: string
  }[],
): SessionInfo[] {
  return dbSessions.map((s) => ({
    sessionId: s.id,
    agentId: s.agent_id,
    taskId: s.task_id,
    workdir: s.workdir,
    runtimeType: s.runtime_type,
  }))
}
