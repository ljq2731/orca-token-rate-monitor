import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as proc from 'node:process'

import {
  parseAcpResponseTimestamps,
  parseAntigravityTranscript,
  parseGenericAgentJsonl,
  parseOpenCodeMessages,
  roundRate,
  type OpenCodeMessageData,
  type ParsedTranscriptMetrics
} from './metrics.ts'
import type { ConversationRate, ConversationStatus } from './protocol.ts'

export type OrcaDomainRecord = {
  sessionId: string
  nativeId: string | null
  allNativeIds: string[]
  provider: string
  workspaceId: string | null
  title: string | null
  updatedAt: number
  claimStatus: string | null
  turnOpen: boolean
}

export type HostAgentInfo = {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
  sessionId?: string | null
}

export type HostSessionInfo = {
  sessionId: string
  agent: string
  title: string
  workspaceId: string | null
  hostId: string
  branch: string | null
  createdAt: number | null
  updatedAt: number
  messageCount: number
  totalTokens: number
  running: boolean
}

export type WorkspaceLookup = {
  byId: Map<string, { id: string; name: string; path: string }>
  byNormalizedPath: Map<string, { id: string; name: string; path: string }>
}

type ReadOnlyDb = {
  all(sql: string, ...params: unknown[]): Record<string, unknown>[]
  close(): void
}

type SqliteOpener = (dbPath: string) => ReadOnlyDb

async function loadSqliteOpener(): Promise<SqliteOpener | null> {
  try {
    const mod = await import('node:sqlite')
    if (typeof mod.DatabaseSync === 'function') {
      return (dbPath: string) => {
        const db = new mod.DatabaseSync(dbPath, { readOnly: true })
        return {
          all: (sql, ...params) => db.prepare(sql).all(...params),
          close: () => db.close()
        }
      }
    }
  } catch {
    // 回退尝试 bun:sqlite
  }
  try {
    const mod = await import('bun:sqlite')
    if (typeof mod.Database === 'function') {
      return (dbPath: string) => {
        const db = new mod.Database(dbPath, { readonly: true, create: false })
        return {
          all: (sql, ...params) => db.query(sql).all(...params),
          close: () => db.close()
        }
      }
    }
  } catch {
    // 无可用内置 SQLite 驱动时优雅降级为纯 JSONL + Host API
  }
  return null
}

type CachedFileMetrics = {
  mtimeMs: number
  size: number
  includeReasoning: boolean
  extraKey: string
  metrics: ParsedTranscriptMetrics
}

type CachedAcpLog = {
  mtimeMs: number
  size: number
  map: Map<string, number>
}

export type ActiveTabFocus = {
  workspaceId: string | null
  tabId: string | null
  sessionId: string | null
  tabTitle: string | null
  tabAgent: string | null
}

type CachedProfileFocus = {
  version: string
  workspaceId: string | null
  focus: ActiveTabFocus
}

type HistoryDeltaTracker = {
  lastTokens: number
  lastAt: number
  latestRate: number | null
  totalDeltaTokens: number
  totalDeltaMs: number
  peakRate: number | null
  turns: number
}

function normalizePathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function fileVersionKey(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null
    const st = fs.statSync(filePath)
    let key = `${st.mtimeMs}:${st.size}`
    const walPath = `${filePath}-wal`
    if (fs.existsSync(walPath)) {
      const wst = fs.statSync(walPath)
      key += `|${wst.mtimeMs}:${wst.size}`
    }
    return key
  } catch {
    return null
  }
}

export function resolveOrcaDataDir(): string {
  const plat = os.platform()
  if (plat === 'win32') {
    const appData = proc.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(appData, 'orca')
  }
  if (plat === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'orca')
  }
  const xdg = proc.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(xdg, 'orca')
}

export function resolveOpenCodeDbPaths(): string[] {
  const candidates: string[] = []
  const home = os.homedir()
  if (proc.env.XDG_DATA_HOME) {
    candidates.push(path.join(proc.env.XDG_DATA_HOME, 'opencode', 'opencode.db'))
  }
  candidates.push(path.join(home, '.local', 'share', 'opencode', 'opencode.db'))
  if (os.platform() === 'win32' && proc.env.APPDATA) {
    candidates.push(path.join(proc.env.APPDATA, 'opencode', 'opencode.db'))
  }
  return [...new Set(candidates)]
}

export class LocalRateCollector {
  private sqliteOpenerPromise: Promise<SqliteOpener | null> | null = null
  private fileCache = new Map<string, CachedFileMetrics>()
  private acpLogCache = new Map<string, CachedAcpLog>()
  private profileFocusCache: CachedProfileFocus | null = null
  private domainCache: {
    version: string
    records: OrcaDomainRecord[]
    openTabSessionIds: Set<string>
  } | null = null
  private openCodeCache: {
    version: string
    includeReasoning: boolean
    sessions: Map<
      string,
      {
        id: string
        title: string
        directory: string
        updatedAt: number
        busy: boolean
        metrics: ParsedTranscriptMetrics
      }
    >
  } | null = null
  private historyDeltas = new Map<string, HistoryDeltaTracker>()
  private orcaDataDir: string

  constructor(orcaDataDir?: string) {
    this.orcaDataDir = orcaDataDir ?? resolveOrcaDataDir()
  }

  private async getSqliteOpener(): Promise<SqliteOpener | null> {
    if (!this.sqliteOpenerPromise) {
      this.sqliteOpenerPromise = loadSqliteOpener()
    }
    return this.sqliteOpenerPromise
  }

  async readOrcaDomainState(): Promise<{
    records: OrcaDomainRecord[]
    byNativeId: Map<string, OrcaDomainRecord>
    bySessionId: Map<string, OrcaDomainRecord>
    openTabSessionIds: Set<string>
    liveSessionIds: Set<string>
  }> {
    const empty = {
      records: [] as OrcaDomainRecord[],
      byNativeId: new Map<string, OrcaDomainRecord>(),
      bySessionId: new Map<string, OrcaDomainRecord>(),
      openTabSessionIds: new Set<string>(),
      liveSessionIds: new Set<string>()
    }

    const dbPath = path.join(this.orcaDataDir, 'agent-session-domain.db')
    const version = fileVersionKey(dbPath)
    if (!version) return empty

    let records: OrcaDomainRecord[]
    let openTabSessionIds: Set<string>

    if (this.domainCache && this.domainCache.version === version) {
      records = this.domainCache.records
      openTabSessionIds = this.domainCache.openTabSessionIds
    } else {
      const openDb = await this.getSqliteOpener()
      if (!openDb) return empty

      records = []
      openTabSessionIds = new Set<string>()
      let db: ReadOnlyDb | null = null
      try {
        db = openDb(dbPath)
        const rows = db.all(
          'SELECT session_id, adopted_native_id, record_json FROM agent_session_records'
        )
        for (const row of rows) {
          const sessionId = typeof row.session_id === 'string' ? row.session_id : ''
          if (!sessionId) continue
          let parsed: Record<string, unknown> = {}
          try {
            parsed = JSON.parse(String(row.record_json ?? '{}')) as Record<string, unknown>
          } catch {
            continue
          }
          const location = parsed.location as Record<string, unknown> | undefined
          const lease = parsed.lease as Record<string, unknown> | undefined
          const lastTurn = parsed.lastTurn as Record<string, unknown> | undefined
          const convTitle = parsed.providerConversationTitle as Record<string, unknown> | undefined
          const title =
            (typeof parsed.conversationName === 'string' && parsed.conversationName.trim()) ||
            (typeof convTitle?.title === 'string' && convTitle.title.trim()) ||
            null

          const chain = Array.isArray(parsed.providerHandleChain)
            ? (parsed.providerHandleChain as { handle?: Record<string, unknown> }[])
            : []
          const allNativeIds: string[] = []
          for (const item of chain) {
            const h = item?.handle
            const nid = h?.nativeId ?? h?.sessionId ?? h?.threadId
            if (typeof nid === 'string' && nid.length > 0 && !allNativeIds.includes(nid)) {
              allNativeIds.push(nid)
            }
          }
          const primaryNative = typeof row.adopted_native_id === 'string' ? row.adopted_native_id : null
          if (primaryNative && !allNativeIds.includes(primaryNative)) {
            allNativeIds.push(primaryNative)
          }

          records.push({
            sessionId,
            nativeId: primaryNative,
            allNativeIds,
            provider: typeof parsed.provider === 'string' ? parsed.provider : 'unknown',
            workspaceId: typeof location?.workspaceId === 'string' ? location.workspaceId : null,
            title,
            updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
            claimStatus: typeof lease?.claimStatus === 'string' ? lease.claimStatus : null,
            turnOpen: lastTurn?.state === 'open'
          })
        }

        try {
          const tabRows = db.all('SELECT session_id FROM agent_session_tabs')
          for (const t of tabRows) {
            if (typeof t.session_id === 'string') openTabSessionIds.add(t.session_id)
          }
        } catch {
          // 某些版本可能不存在 agent_session_tabs
        }

        this.domainCache = { version, records, openTabSessionIds }
      } catch {
        return empty
      } finally {
        try {
          db?.close()
        } catch {
          // ignore
        }
      }
    }

    const byNativeId = new Map<string, OrcaDomainRecord>()
    const bySessionId = new Map<string, OrcaDomainRecord>()
    const liveSessionIds = new Set<string>()
    for (const r of records) {
      bySessionId.set(r.sessionId, r)
      if (r.nativeId) byNativeId.set(r.nativeId, r)
      for (const nid of r.allNativeIds) {
        if (!byNativeId.has(nid)) byNativeId.set(nid, r)
      }
      if (r.claimStatus === 'live') {
        liveSessionIds.add(r.sessionId)
        if (r.nativeId) liveSessionIds.add(r.nativeId)
      }
    }

    return { records, byNativeId, bySessionId, openTabSessionIds, liveSessionIds }
  }

  private readAntigravityTitle(profileDir: string, nativeId: string): string | null {
    try {
      const metaPath = path.join(profileDir, 'cache', 'conversation_metadata.json')
      if (!fs.existsSync(metaPath)) return null
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        conversations?: Record<string, { summary?: { Title?: string } }>
      }
      const title = meta.conversations?.[nativeId]?.summary?.Title
      return typeof title === 'string' && title.trim() ? title.trim() : null
    } catch {
      return null
    }
  }

  private readAcpResponseMap(profileDir: string): { map: Map<string, number>; version: string } {
    const combined = new Map<string, number>()
    const logDir = path.join(profileDir, 'log')
    if (!fs.existsSync(logDir)) return { map: combined, version: '' }

    let files: string[]
    try {
      files = fs.readdirSync(logDir).filter((f) => f.startsWith('acp-server-') && f.endsWith('.log'))
    } catch {
      return { map: combined, version: '' }
    }

    const versionParts: string[] = []
    for (const fn of files) {
      const fullPath = path.join(logDir, fn)
      let st: fs.Stats
      try {
        st = fs.statSync(fullPath)
      } catch {
        continue
      }
      versionParts.push(`${fn}:${st.size}`)

      const cached = this.acpLogCache.get(fullPath)
      let logMap: Map<string, number>
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        logMap = cached.map
      } else {
        const yearMatch = fn.match(/^acp-server-(\d{4})/)
        const year = yearMatch ? Number(yearMatch[1]) : new Date(st.mtimeMs).getFullYear()
        try {
          const text = fs.readFileSync(fullPath, 'utf8')
          logMap = parseAcpResponseTimestamps(text, year)
          this.acpLogCache.set(fullPath, { mtimeMs: st.mtimeMs, size: st.size, map: logMap })
        } catch {
          continue
        }
      }

      for (const [rid, ts] of logMap.entries()) {
        if (!combined.has(rid)) combined.set(rid, ts)
      }
    }

    return { map: combined, version: versionParts.join('|') }
  }

  collectAntigravity(
    domainByNativeId: Map<string, OrcaDomainRecord>,
    workspaces: WorkspaceLookup
  ): ConversationRate[] {
    const results: ConversationRate[] = []
    const sessionsRoot = path.join(this.orcaDataDir, 'agy-sessions')
    if (!fs.existsSync(sessionsRoot)) return results

    let profiles: fs.Dirent[]
    try {
      profiles = fs.readdirSync(sessionsRoot, { withFileTypes: true })
    } catch {
      return results
    }

    for (const prof of profiles) {
      if (!prof.isDirectory()) continue
      const profileDir = path.join(sessionsRoot, prof.name)
      const brainDir = path.join(profileDir, 'brain')
      if (!fs.existsSync(brainDir)) continue

      const acpInfo = this.readAcpResponseMap(profileDir)

      let brains: fs.Dirent[]
      try {
        brains = fs.readdirSync(brainDir, { withFileTypes: true })
      } catch {
        continue
      }

      for (const b of brains) {
        if (!b.isDirectory()) continue
        const nativeId = b.name
        const logsDir = path.join(brainDir, nativeId, '.system_generated', 'logs')
        const fullPath = path.join(logsDir, 'transcript_full.jsonl')
        const compactPath = path.join(logsDir, 'transcript.jsonl')
        const transcriptPath = fs.existsSync(fullPath) ? fullPath : compactPath
        if (!fs.existsSync(transcriptPath)) continue

        let st: fs.Stats
        try {
          st = fs.statSync(transcriptPath)
        } catch {
          continue
        }
        if (st.size === 0) continue

        let metrics: ParsedTranscriptMetrics
        const cached = this.fileCache.get(transcriptPath)
        if (
          cached &&
          cached.mtimeMs === st.mtimeMs &&
          cached.size === st.size &&
          cached.extraKey === acpInfo.version
        ) {
          metrics = cached.metrics
        } else {
          try {
            const text = fs.readFileSync(transcriptPath, 'utf8')
            metrics = parseAntigravityTranscript(text, st.mtimeMs, acpInfo.map)
            this.fileCache.set(transcriptPath, {
              mtimeMs: st.mtimeMs,
              size: st.size,
              includeReasoning: true,
              extraKey: acpInfo.version,
              metrics
            })
          } catch {
            continue
          }
        }

        if (metrics.outputTokens === 0 && metrics.turns === 0) continue

        const domain = domainByNativeId.get(nativeId)
        const isPrimaryLink = domain?.nativeId === nativeId
        const workspaceId = domain?.workspaceId ?? null
        const workspaceName = workspaceId ? workspaces.byId.get(workspaceId)?.name ?? null : null
        const title =
          (isPrimaryLink ? domain?.title : null) ??
          this.readAntigravityTitle(profileDir, nativeId) ??
          domain?.title ??
          `Antigravity ${nativeId.slice(0, 8)}`

        const isRecentlyWritten = Date.now() - st.mtimeMs < 15_000
        let status: ConversationStatus = 'done'
        if (isPrimaryLink && domain?.claimStatus === 'live' && (domain.turnOpen || isRecentlyWritten)) {
          status = 'working'
        } else if (isPrimaryLink && domain?.claimStatus === 'live') {
          status = 'idle'
        }

        results.push({
          id: isPrimaryLink && domain ? domain.sessionId : nativeId,
          nativeId,
          title,
          agent: 'antigravity',
          model: metrics.model,
          workspaceId,
          workspaceName,
          status,
          latestTokPerSec: metrics.latestTokPerSec,
          avgTokPerSec: metrics.avgTokPerSec,
          peakTokPerSec: metrics.peakTokPerSec,
          avgTtftMs: metrics.avgTtftMs,
          lastTtftMs: metrics.lastTtftMs,
          outputTokens: metrics.outputTokens,
          rawOutputTokens: metrics.rawOutputTokens,
          reasoningTokens: metrics.reasoningTokens,
          contextTokens: metrics.contextTokens,
          inputTokens: metrics.inputTokens,
          cacheReadTokens: metrics.cacheReadTokens,
          totalTokens: metrics.totalTokens,
          turns: metrics.turns,
          updatedAt: Math.max(metrics.updatedAt, isPrimaryLink ? domain?.updatedAt ?? 0 : 0),
          source: 'antigravity',
          recentTurns: metrics.recentTurns
        })
      }
    }

    return results
  }

  async collectOpenCode(
    domainByNativeId: Map<string, OrcaDomainRecord>,
    workspaces: WorkspaceLookup,
    includeReasoning: boolean
  ): Promise<ConversationRate[]> {
    const dbPath = resolveOpenCodeDbPaths().find((p) => fs.existsSync(p))
    if (!dbPath) return []

    const version = fileVersionKey(dbPath)
    if (!version) return []

    let sessionMap: NonNullable<LocalRateCollector['openCodeCache']>['sessions']
    if (
      this.openCodeCache &&
      this.openCodeCache.version === version &&
      this.openCodeCache.includeReasoning === includeReasoning
    ) {
      sessionMap = this.openCodeCache.sessions
    } else {
      const openDb = await this.getSqliteOpener()
      if (!openDb) return []

      sessionMap = new Map()
      let db: ReadOnlyDb | null = null
      try {
        db = openDb(dbPath)
        const sessionRows = db.all(
          `SELECT id, title, directory, time_updated, time_busy, time_idle, tokens_output, tokens_reasoning
           FROM session_v2
           WHERE (COALESCE(tokens_output, 0) + COALESCE(tokens_reasoning, 0)) > 0
           ORDER BY time_updated DESC
           LIMIT 60`
        )

        const msgSql = `SELECT data FROM session_message
           WHERE session_id = ? AND type = 'assistant'
           ORDER BY seq ASC`

        for (const row of sessionRows) {
          const id = typeof row.id === 'string' ? row.id : ''
          if (!id) continue
          const msgRows = db.all(msgSql, id)
          const parsedMsgs: OpenCodeMessageData[] = []
          for (const mr of msgRows) {
            if (typeof mr.data !== 'string') continue
            try {
              parsedMsgs.push(JSON.parse(mr.data) as OpenCodeMessageData)
            } catch {
              // skip
            }
          }

          const updatedAt = typeof row.time_updated === 'number' ? row.time_updated : 0
          const timeBusy = typeof row.time_busy === 'number' ? row.time_busy : 0
          const timeIdle = typeof row.time_idle === 'number' ? row.time_idle : 0
          const metrics = parseOpenCodeMessages(parsedMsgs, includeReasoning, updatedAt)
          if (metrics.outputTokens === 0 && metrics.turns === 0) continue

          sessionMap.set(id, {
            id,
            title:
              (typeof row.title === 'string' && row.title.trim()) || `OpenCode ${id.slice(0, 8)}`,
            directory: typeof row.directory === 'string' ? row.directory : '',
            updatedAt: Math.max(updatedAt, metrics.updatedAt),
            busy: timeBusy > timeIdle && Date.now() - timeBusy < 30 * 60 * 1000,
            metrics
          })
        }

        this.openCodeCache = { version, includeReasoning, sessions: sessionMap }
      } catch {
        return []
      } finally {
        try {
          db?.close()
        } catch {
          // ignore
        }
      }
    }

    const results: ConversationRate[] = []
    for (const entry of sessionMap.values()) {
      const domain = domainByNativeId.get(entry.id)
      let workspaceId = domain?.workspaceId ?? null
      let workspaceName = workspaceId ? workspaces.byId.get(workspaceId)?.name ?? null : null
      if (!workspaceId && entry.directory) {
        const ws = workspaces.byNormalizedPath.get(normalizePathKey(entry.directory))
        if (ws) {
          workspaceId = ws.id
          workspaceName = ws.name
        }
      }

      let status: ConversationStatus = 'done'
      if (entry.busy || (domain?.claimStatus === 'live' && domain.turnOpen)) {
        status = 'working'
      } else if (domain?.claimStatus === 'live') {
        status = 'idle'
      }

      results.push({
        id: domain?.sessionId ?? entry.id,
        nativeId: entry.id,
        title: domain?.title ?? entry.title,
        agent: 'opencode',
        model: entry.metrics.model,
        workspaceId,
        workspaceName,
        status,
        latestTokPerSec: entry.metrics.latestTokPerSec,
        avgTokPerSec: entry.metrics.avgTokPerSec,
        peakTokPerSec: entry.metrics.peakTokPerSec,
        avgTtftMs: entry.metrics.avgTtftMs,
        lastTtftMs: entry.metrics.lastTtftMs,
        outputTokens: entry.metrics.outputTokens,
        rawOutputTokens: entry.metrics.rawOutputTokens,
        reasoningTokens: entry.metrics.reasoningTokens,
        contextTokens: entry.metrics.contextTokens,
        inputTokens: entry.metrics.inputTokens,
        cacheReadTokens: entry.metrics.cacheReadTokens,
        totalTokens: entry.metrics.totalTokens,
        turns: entry.metrics.turns,
        updatedAt: Math.max(entry.updatedAt, domain?.updatedAt ?? 0),
        source: 'opencode',
        recentTurns: entry.metrics.recentTurns
      })
    }

    return results
  }

  private collectJsonlRoot(
    rootDir: string,
    kind: 'claude' | 'codex',
    domainByNativeId: Map<string, OrcaDomainRecord>,
    workspaces: WorkspaceLookup,
    includeReasoning: boolean
  ): ConversationRate[] {
    if (!fs.existsSync(rootDir)) return []

    const files: { filePath: string; mtimeMs: number; size: number }[] = []
    const walk = (dir: string, depth: number): void => {
      if (depth > 4) return
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          walk(full, depth + 1)
        } else if (e.isFile() && e.name.endsWith('.jsonl')) {
          try {
            const st = fs.statSync(full)
            if (st.size > 0 && st.size <= 32 * 1024 * 1024) {
              files.push({ filePath: full, mtimeMs: st.mtimeMs, size: st.size })
            }
          } catch {
            // ignore
          }
        }
      }
    }
    walk(rootDir, 0)

    files.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const recent = files.slice(0, 20)
    const results: ConversationRate[] = []

    for (const f of recent) {
      const nativeId = path.basename(f.filePath, '.jsonl')
      let metrics: ParsedTranscriptMetrics
      const cached = this.fileCache.get(f.filePath)
      if (
        cached &&
        cached.mtimeMs === f.mtimeMs &&
        cached.size === f.size &&
        cached.includeReasoning === includeReasoning
      ) {
        metrics = cached.metrics
      } else {
        try {
          const text = fs.readFileSync(f.filePath, 'utf8')
          metrics = parseGenericAgentJsonl(text, includeReasoning, f.mtimeMs)
          this.fileCache.set(f.filePath, {
            mtimeMs: f.mtimeMs,
            size: f.size,
            includeReasoning,
            extraKey: '',
            metrics
          })
        } catch {
          continue
        }
      }

      if (metrics.outputTokens === 0 && metrics.turns === 0) continue

      const domain = domainByNativeId.get(nativeId)
      const workspaceId = domain?.workspaceId ?? null
      const workspaceName = workspaceId ? workspaces.byId.get(workspaceId)?.name ?? null : null
      const status: ConversationStatus =
        domain?.claimStatus === 'live' && domain.turnOpen ? 'working' : 'done'

      results.push({
        id: domain?.sessionId ?? nativeId,
        nativeId,
        title: domain?.title ?? `${kind === 'claude' ? 'Claude' : 'Codex'} ${nativeId.slice(0, 8)}`,
        agent: kind,
        model: metrics.model,
        workspaceId,
        workspaceName,
        status,
        latestTokPerSec: metrics.latestTokPerSec,
        avgTokPerSec: metrics.avgTokPerSec,
        peakTokPerSec: metrics.peakTokPerSec,
        avgTtftMs: null,
        lastTtftMs: null,
        outputTokens: metrics.outputTokens,
        rawOutputTokens: metrics.rawOutputTokens,
        reasoningTokens: metrics.reasoningTokens,
        contextTokens: metrics.contextTokens,
        inputTokens: metrics.inputTokens,
        cacheReadTokens: metrics.cacheReadTokens,
        totalTokens: metrics.totalTokens,
        turns: metrics.turns,
        updatedAt: Math.max(metrics.updatedAt, domain?.updatedAt ?? 0),
        source: kind,
        recentTurns: metrics.recentTurns
      })
    }

    return results
  }

  /**
   * 对 Orca agent.listSessions 返回但未被本机详细日志覆盖的会话，
   * 利用轮询间 totalTokens 的实时增量计算速率。
   */
  mergeHostSessions(
    existing: ConversationRate[],
    hostSessions: readonly HostSessionInfo[],
    hostAgents: readonly HostAgentInfo[],
    workspaces: WorkspaceLookup,
    now: number
  ): ConversationRate[] {
    const byId = new Map<string, ConversationRate>()
    const byNativeId = new Map<string, ConversationRate>()
    for (const c of existing) {
      byId.set(c.id, c)
      if (c.nativeId) byNativeId.set(c.nativeId, c)
    }

    // 应用 agents.list 的实时状态（working / waiting / blocked / done）
    for (const agent of hostAgents) {
      if (!agent.sessionId) continue
      const match = byId.get(agent.sessionId) ?? byNativeId.get(agent.sessionId)
      if (match) {
        match.status = agent.state
      }
    }

    for (const hs of hostSessions) {
      const matched = byId.get(hs.sessionId) ?? byNativeId.get(hs.sessionId)
      if (matched) {
        if (hs.running && matched.status !== 'working') {
          matched.status = 'working'
        }
        if (!matched.workspaceId && hs.workspaceId) {
          matched.workspaceId = hs.workspaceId
          matched.workspaceName = workspaces.byId.get(hs.workspaceId)?.name ?? null
        }
        continue
      }

      if (hs.totalTokens <= 0) continue

      const prev = this.historyDeltas.get(hs.sessionId)
      if (!prev) {
        this.historyDeltas.set(hs.sessionId, {
          lastTokens: hs.totalTokens,
          lastAt: now,
          latestRate: null,
          totalDeltaTokens: 0,
          totalDeltaMs: 0,
          peakRate: null,
          turns: 0
        })
      } else if (hs.totalTokens > prev.lastTokens) {
        const dtMs = now - prev.lastAt
        const dTok = hs.totalTokens - prev.lastTokens
        if (dtMs >= 200 && dtMs <= 120_000) {
          const rate = roundRate(dTok / (dtMs / 1000))
          if (rate > 0 && rate <= 2000) {
            prev.latestRate = rate
            prev.totalDeltaTokens += dTok
            prev.totalDeltaMs += dtMs
            prev.peakRate = prev.peakRate === null ? rate : Math.max(prev.peakRate, rate)
            prev.turns += 1
          }
        }
        prev.lastTokens = hs.totalTokens
        prev.lastAt = now
      }

      const tracker = this.historyDeltas.get(hs.sessionId)
      const avgFromDeltas =
        tracker && tracker.totalDeltaMs > 0
          ? roundRate(tracker.totalDeltaTokens / (tracker.totalDeltaMs / 1000))
          : null

      const workspaceName = hs.workspaceId ? workspaces.byId.get(hs.workspaceId)?.name ?? null : null
      const item: ConversationRate = {
        id: hs.sessionId,
        nativeId: hs.sessionId,
        title: hs.title || `${hs.agent} ${hs.sessionId.slice(0, 8)}`,
        agent: hs.agent,
        model: null,
        workspaceId: hs.workspaceId,
        workspaceName,
        status: hs.running ? 'working' : 'done',
        latestTokPerSec: tracker?.latestRate ?? null,
        avgTokPerSec: avgFromDeltas,
        peakTokPerSec: tracker?.peakRate ?? null,
        avgTtftMs: null,
        lastTtftMs: null,
        outputTokens: hs.totalTokens,
        rawOutputTokens: hs.totalTokens,
        reasoningTokens: 0,
        contextTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: hs.totalTokens,
        turns: tracker?.turns ?? hs.messageCount,
        updatedAt: hs.updatedAt,
        source: 'orca-history',
        recentTurns: []
      }
      byId.set(item.id, item)
    }

    return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  private resolveProfileStateDbPath(): string | null {
    let profileId = 'local-default'
    try {
      const idxPath = path.join(this.orcaDataDir, 'orca-profile-index.json')
      if (fs.existsSync(idxPath)) {
        const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8')) as { activeProfileId?: string }
        if (typeof idx.activeProfileId === 'string' && idx.activeProfileId.trim()) {
          profileId = idx.activeProfileId.trim()
        }
      }
    } catch {
      // ignore
    }
    const dbPath = path.join(this.orcaDataDir, 'profiles', profileId, 'profile-state.db')
    return fs.existsSync(dbPath) ? dbPath : null
  }

  /** 极轻量 stat 检查，用于快速感知用户切换了会话 Tab */
  getProfileStateVersion(): string | null {
    const dbPath = this.resolveProfileStateDbPath()
    return dbPath ? fileVersionKey(dbPath) : null
  }

  /**
   * 从当前 profile 的 profile-state.db (domain = 'workspaceSession') 读取精确的聚焦工作区与激活会话 Tab。
   * 解决同一工作区内同时打开多个对话（如 Antigravity + OpenCode）时切换标签无法被 workspace.readContext 区分的问题。
   */
  async readActiveTabFocus(focusedWorkspaceId: string | null): Promise<ActiveTabFocus> {
    const empty: ActiveTabFocus = {
      workspaceId: focusedWorkspaceId,
      tabId: null,
      sessionId: null,
      tabTitle: null,
      tabAgent: null
    }
    const dbPath = this.resolveProfileStateDbPath()
    if (!dbPath) return empty

    const version = fileVersionKey(dbPath)
    if (!version) return empty

    if (
      this.profileFocusCache &&
      this.profileFocusCache.version === version &&
      this.profileFocusCache.workspaceId === focusedWorkspaceId
    ) {
      return this.profileFocusCache.focus
    }

    const openDb = await this.getSqliteOpener()
    if (!openDb) return empty

    let db: ReadOnlyDb | null = null
    try {
      db = openDb(dbPath)
      const rows = db.all(
        `SELECT part_key, payload FROM profile_state_document_parts
         WHERE domain = 'workspaceSession'
           AND (
             part_key IN ('["activeWorkspaceKey"]', '["activeWorktreeId"]', '["activeTabId"]')
             OR part_key LIKE '["activeGroupIdByWorktree",%'
             OR part_key LIKE '["activeTabIdByWorktree",%'
             OR part_key LIKE '["tabGroups",%'
             OR part_key LIKE '["unifiedTabs",%'
           )`
      )

      const byKey = new Map<string, unknown>()
      for (const r of rows) {
        if (typeof r.part_key !== 'string' || typeof r.payload !== 'string') continue
        try {
          byKey.set(r.part_key, JSON.parse(r.payload))
        } catch {
          // ignore
        }
      }

      // 优先以 Host API 实时上报的 focusedWorkspaceId 为权威，缺失时才回退 profile-state.db
      let workspaceId: string | null = focusedWorkspaceId
      if (!workspaceId) {
        const rawWsKey = byKey.get('["activeWorkspaceKey"]')
        const rawWtId = byKey.get('["activeWorktreeId"]')
        if (typeof rawWsKey === 'string' && rawWsKey.length > 0) {
          workspaceId = rawWsKey.startsWith('worktree:')
            ? rawWsKey.slice('worktree:'.length)
            : rawWsKey
        } else if (typeof rawWtId === 'string' && rawWtId.length > 0) {
          workspaceId = rawWtId
        }
      }

      let activeTabId: string | null = null
      if (workspaceId) {
        const activeGroupKey = JSON.stringify(['activeGroupIdByWorktree', workspaceId])
        const tabGroupsKey = JSON.stringify(['tabGroups', workspaceId])
        const activeTabKey = JSON.stringify(['activeTabIdByWorktree', workspaceId])

        const activeGroupId = byKey.get(activeGroupKey)
        const tabGroups = byKey.get(tabGroupsKey)
        if (Array.isArray(tabGroups)) {
          const group =
            tabGroups.find(
              (g) =>
                g &&
                typeof g === 'object' &&
                (g as Record<string, unknown>).id === activeGroupId
            ) ?? tabGroups[0]
          const grpActive =
            group && typeof group === 'object'
              ? (group as Record<string, unknown>).activeTabId
              : null
          if (typeof grpActive === 'string' && grpActive.length > 0) {
            activeTabId = grpActive
          }
        }
        if (!activeTabId) {
          const direct = byKey.get(activeTabKey)
          if (typeof direct === 'string' && direct.length > 0) {
            activeTabId = direct
          }
        }
      }

      if (!activeTabId) {
        const globalActive = byKey.get('["activeTabId"]')
        if (typeof globalActive === 'string' && globalActive.length > 0) {
          activeTabId = globalActive
        }
      }

      let sessionId: string | null = null
      let tabTitle: string | null = null
      let tabAgent: string | null = null

      if (workspaceId && activeTabId) {
        const unifiedTabs = byKey.get(JSON.stringify(['unifiedTabs', workspaceId]))
        if (Array.isArray(unifiedTabs)) {
          const tab = unifiedTabs.find(
            (t) => t && typeof t === 'object' && (t as Record<string, unknown>).id === activeTabId
          ) as Record<string, unknown> | undefined
          if (tab) {
            if (tab.contentType === 'agent-session' && typeof tab.entityId === 'string') {
              sessionId = tab.entityId
            }
            if (typeof tab.customLabel === 'string' && tab.customLabel.trim()) {
              tabTitle = tab.customLabel.trim()
            } else if (typeof tab.label === 'string' && tab.label.trim()) {
              tabTitle = tab.label.trim()
            }
            if (typeof tab.agentSessionAgent === 'string' && tab.agentSessionAgent.trim()) {
              tabAgent = tab.agentSessionAgent.trim()
            }
          }
        }
      }

      if (!sessionId && activeTabId && activeTabId.startsWith('structured-agent-session-')) {
        sessionId = activeTabId.slice('structured-agent-session-'.length)
      }

      const focus: ActiveTabFocus = {
        workspaceId,
        tabId: activeTabId,
        sessionId,
        tabTitle,
        tabAgent
      }
      this.profileFocusCache = { version, workspaceId: focusedWorkspaceId, focus }
      return focus
    } catch {
      return empty
    } finally {
      try {
        db?.close()
      } catch {
        // ignore
      }
    }
  }

  async collectAll(params: {
    workspaces: WorkspaceLookup
    hostSessions: readonly HostSessionInfo[]
    hostAgents: readonly HostAgentInfo[]
    focusedWorkspaceId: string | null
    includeReasoning: boolean
    now?: number
  }): Promise<{
    conversations: ConversationRate[]
    liveSessionIds: Set<string>
    openTabSessionIds: Set<string>
    activeFocus: ActiveTabFocus
  }> {
    const now = params.now ?? Date.now()
    const [domain, activeFocus] = await Promise.all([
      this.readOrcaDomainState(),
      this.readActiveTabFocus(params.focusedWorkspaceId)
    ])

    const agy = this.collectAntigravity(domain.byNativeId, params.workspaces)
    const opencode = await this.collectOpenCode(
      domain.byNativeId,
      params.workspaces,
      params.includeReasoning
    )
    const home = os.homedir()
    const claude = this.collectJsonlRoot(
      path.join(home, '.claude', 'projects'),
      'claude',
      domain.byNativeId,
      params.workspaces,
      params.includeReasoning
    )
    const codex = this.collectJsonlRoot(
      path.join(home, '.codex', 'sessions'),
      'codex',
      domain.byNativeId,
      params.workspaces,
      params.includeReasoning
    )

    const merged = this.mergeHostSessions(
      [...agy, ...opencode, ...claude, ...codex],
      params.hostSessions,
      params.hostAgents,
      params.workspaces,
      now
    )

    return {
      conversations: merged,
      liveSessionIds: domain.liveSessionIds,
      openTabSessionIds: domain.openTabSessionIds,
      activeFocus
    }
  }
}

export function buildWorkspaceLookup(
  workspaces: readonly { id: string; name: string; path: string }[]
): WorkspaceLookup {
  const byId = new Map<string, { id: string; name: string; path: string }>()
  const byNormalizedPath = new Map<string, { id: string; name: string; path: string }>()
  for (const ws of workspaces) {
    byId.set(ws.id, ws)
    if (ws.path) {
      byNormalizedPath.set(normalizePathKey(ws.path), ws)
    }
  }
  return { byId, byNormalizedPath }
}
