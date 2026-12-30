import type {
  ConversationRate,
  DisplayMode,
  RateSource,
  RateTurnSample,
  RatesSnapshot
} from './protocol.ts'

export const DISPLAY_MODES: readonly DisplayMode[] = [
  'current',
  'latest',
  'average',
  'compact',
  'fleet'
]

export const DISPLAY_MODE_LABELS: Record<DisplayMode, string> = {
  current: '当前对话（最新 + 均值）',
  latest: '仅最新一轮速率',
  average: '仅对话平均速率',
  compact: '精简模式',
  fleet: '当前对话 + 活跃会话数'
}

const MAX_REASONABLE_TOK_PER_SEC = 2000
const MAX_TURN_DURATION_MS = 10 * 60 * 1000
const MAX_RECENT_TURNS = 8

export function normalizeDisplayMode(value: unknown): DisplayMode {
  if (typeof value === 'string' && (DISPLAY_MODES as readonly string[]).includes(value)) {
    return value as DisplayMode
  }
  return 'current'
}

export function nextDisplayMode(current: DisplayMode): DisplayMode {
  const index = DISPLAY_MODES.indexOf(current)
  return DISPLAY_MODES[(index + 1) % DISPLAY_MODES.length]
}

export function roundRate(rate: number): number {
  return Math.round(rate * 10) / 10
}

export function formatRate(rate: number | null, compact = false): string {
  if (rate === null || !Number.isFinite(rate) || rate <= 0) {
    return compact ? '— t/s' : '— tok/s'
  }
  const value = rate >= 100 ? Math.round(rate).toString() : rate.toFixed(1)
  return compact ? `${value} t/s` : `${value} tok/s`
}

export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 10_000) return `${Math.round(count / 1_000)}k`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`
  return Math.round(count).toString()
}

export function formatTtft(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '—'
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.round(ms)}ms`
}

export function agentDisplayName(agent: string): string {
  switch (agent.toLowerCase()) {
    case 'antigravity':
      return 'Antigravity'
    case 'opencode':
    case 'opencode2':
      return 'OpenCode'
    case 'claude':
      return 'Claude'
    case 'codex':
      return 'Codex'
    case 'gemini':
      return 'Gemini'
    default:
      return agent || 'Agent'
  }
}

export function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  if (maxLength <= 1) return text.slice(0, maxLength)
  return `${text.slice(0, maxLength - 1)}…`
}

export type ParsedTranscriptMetrics = {
  model: string | null
  latestTokPerSec: number | null
  avgTokPerSec: number | null
  peakTokPerSec: number | null
  avgTtftMs: number | null
  lastTtftMs: number | null
  outputTokens: number
  rawOutputTokens: number
  reasoningTokens: number
  contextTokens: number
  inputTokens: number
  cacheReadTokens: number
  totalTokens: number
  turns: number
  updatedAt: number
  recentTurns: RateTurnSample[]
}

function finalizeSamples(
  samples: RateTurnSample[],
  totals: {
    model: string | null
    outputTokens: number
    rawOutputTokens: number
    reasoningTokens: number
    contextTokens: number
    inputTokens: number
    cacheReadTokens: number
    updatedAt: number
  }
): ParsedTranscriptMetrics {
  let timedTokens = 0
  let timedDurationMs = 0
  let peak: number | null = null
  let ttftSum = 0
  let ttftCount = 0
  let lastTtftMs: number | null = null

  for (const sample of samples) {
    timedTokens += sample.outputTokens
    timedDurationMs += sample.durationMs
    if (peak === null || sample.tokPerSec > peak) {
      peak = sample.tokPerSec
    }
    if (sample.ttftMs !== null && sample.ttftMs > 0) {
      ttftSum += sample.ttftMs
      ttftCount += 1
      lastTtftMs = sample.ttftMs
    }
  }

  const latest = samples.length > 0 ? samples[samples.length - 1].tokPerSec : null
  const avg = timedDurationMs > 0 ? roundRate(timedTokens / (timedDurationMs / 1000)) : null
  const totalTokens = totals.inputTokens + totals.cacheReadTokens + totals.outputTokens

  return {
    model: totals.model,
    latestTokPerSec: latest,
    avgTokPerSec: avg,
    peakTokPerSec: peak !== null ? roundRate(peak) : null,
    avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
    lastTtftMs: lastTtftMs !== null ? Math.round(lastTtftMs) : null,
    outputTokens: totals.outputTokens,
    rawOutputTokens: totals.rawOutputTokens,
    reasoningTokens: totals.reasoningTokens,
    contextTokens: totals.contextTokens,
    inputTokens: totals.inputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    totalTokens,
    turns: samples.length,
    updatedAt: totals.updatedAt,
    recentTurns: samples.slice(-MAX_RECENT_TURNS)
  }
}

type AntigravityStep = {
  type?: string
  status?: string
  created_at?: string
  model?: string
  input_tokens?: number
  cache_read_tokens?: number
  output_tokens?: number
  response_id?: string
  tool_calls?: unknown[]
}

/**
 * 解析 Antigravity 的 transcript_full.jsonl / transcript.jsonl。
 * - 只把紧随 PLANNER_RESPONSE 之后、数量不超过 tool_calls.length 的 GENERIC 步骤视为工具调用；
 *   遇到 ERROR_MESSAGE / SYSTEM_MESSAGE / USER_INPUT / PLANNER_RESPONSE 立即停止，防止误将异常或空闲间隔算作生成时长。
 * - 若提供了来自 acp-server-*.log 的 responseFirstTokenMs（response_id -> 首包到达毫秒时间戳），
 *   则扣除 TTFT（firstToken - created_at），直接计算纯解码速率，同时统计真实 TTFT。
 */
export function parseAntigravityTranscript(
  rawText: string,
  fileMtimeMs?: number,
  responseFirstTokenMs?: ReadonlyMap<string, number>
): ParsedTranscriptMetrics {
  const steps: AntigravityStep[] = []
  for (const rawLine of rawText.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line) as AntigravityStep
      if (parsed && typeof parsed === 'object') {
        steps.push(parsed)
      }
    } catch {
      // 忽略写入中的半行 JSON
    }
  }

  const samples: RateTurnSample[] = []
  let model: string | null = null
  let outputTokens = 0
  let inputTokens = 0
  let cacheReadTokens = 0
  let contextTokens = 0
  let updatedAt = fileMtimeMs && Number.isFinite(fileMtimeMs) ? fileMtimeMs : 0

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]
    const createdMs = typeof step.created_at === 'string' ? Date.parse(step.created_at) : NaN
    if (Number.isFinite(createdMs) && createdMs > updatedAt) {
      updatedAt = createdMs
    }

    if (step.type !== 'PLANNER_RESPONSE') continue

    const out = typeof step.output_tokens === 'number' && step.output_tokens > 0 ? step.output_tokens : 0
    const inp = typeof step.input_tokens === 'number' && step.input_tokens > 0 ? step.input_tokens : 0
    const cache =
      typeof step.cache_read_tokens === 'number' && step.cache_read_tokens > 0
        ? step.cache_read_tokens
        : 0

    if (typeof step.model === 'string' && step.model.length > 0) {
      model = step.model
    }
    outputTokens += out
    inputTokens += inp
    cacheReadTokens += cache
    if (inp + cache > 0) {
      contextTokens = inp + cache
    }

    if (out <= 0 || !Number.isFinite(createdMs)) continue

    // 只扫描紧跟在当前 PLANNER_RESPONSE 之后的 GENERIC 工具步骤，数量不超过 tool_calls.length
    const expectedTools = Array.isArray(step.tool_calls) ? step.tool_calls.length : 0
    let endMs = NaN
    let endFromFileMtime = false
    let matchedTools = 0

    if (expectedTools > 0) {
      for (let j = i + 1; j < steps.length && matchedTools < expectedTools; j += 1) {
        const nextStep = steps[j]
        if (nextStep.type !== 'GENERIC') break
        matchedTools += 1
        const nextMs =
          typeof nextStep.created_at === 'string' ? Date.parse(nextStep.created_at) : NaN
        if (Number.isFinite(nextMs) && nextMs >= createdMs) {
          endMs = nextMs
        }
      }
    }

    // 仅当它是整个文件的最后一条记录且无后续工具调用（纯文本最终回复）时，才使用 fileMtimeMs
    const isFileLastStep = i === steps.length - 1
    if (
      !Number.isFinite(endMs) &&
      isFileLastStep &&
      expectedTools === 0 &&
      typeof fileMtimeMs === 'number' &&
      Number.isFinite(fileMtimeMs) &&
      fileMtimeMs > createdMs &&
      fileMtimeMs - createdMs <= 180_000
    ) {
      endMs = fileMtimeMs
      endFromFileMtime = true
    }

    if (!Number.isFinite(endMs)) continue

    // 查表获取 acp-server.log 中的毫秒级首响应时间戳（用于扣除 TTFT）
    const rid = typeof step.response_id === 'string' ? step.response_id : ''
    const rawFirstToken = rid && responseFirstTokenMs ? responseFirstTokenMs.get(rid) : undefined
    let ttftMs: number | null = null
    let durationMs: number

    if (
      typeof rawFirstToken === 'number' &&
      Number.isFinite(rawFirstToken) &&
      rawFirstToken >= createdMs - 1000 &&
      rawFirstToken <= endMs + 1000
    ) {
      const clampedFirst = Math.max(createdMs, rawFirstToken)
      const measuredTtft = clampedFirst - createdMs
      if (measuredTtft >= 0 && measuredTtft <= 300_000) {
        ttftMs = Math.round(measuredTtft)
      }
      // transcript created_at 截断到整秒（平均少算 0.5s）；fileMtimeMs 已有毫秒精度无需补正
      const adjustedEndMs = endFromFileMtime ? endMs : endMs + 500
      durationMs = adjustedEndMs - clampedFirst
      // 秒级截断下极短生成（< 800ms 或 < 100 tok 且 < 1.5s）波动过大，跳过瞬时速率采样
      if (durationMs < 800 || (out < 100 && durationMs < 1500)) continue
    } else {
      // 无首包时间戳时的端到端回退
      durationMs = endMs - createdMs
      if (durationMs === 0) {
        if (out >= 30) durationMs = 1000
        else continue
      }
      // 过滤明显被长 TTFT 拖垮的短输出（例如 400k 上下文下 100 tok 等了 25s 首字）
      if (out < 150 && durationMs > 12_000) continue
      if (durationMs < 250) continue
    }

    if (durationMs > MAX_TURN_DURATION_MS) continue

    const tokPerSec = out / (durationMs / 1000)
    if (tokPerSec <= 0 || tokPerSec > MAX_REASONABLE_TOK_PER_SEC) continue

    samples.push({
      at: endMs,
      outputTokens: out,
      reasoningTokens: 0,
      inputTokens: inp,
      durationMs,
      tokPerSec: roundRate(tokPerSec),
      ttftMs,
      model: step.model ?? model
    })
  }

  return finalizeSamples(samples, {
    model,
    outputTokens,
    rawOutputTokens: outputTokens,
    reasoningTokens: 0,
    contextTokens,
    inputTokens,
    cacheReadTokens,
    updatedAt
  })
}

/**
 * 从 Antigravity acp-server-*.log 解析每条 SSE 请求的首包到达时间（ResponseID -> ms）。
 * glog 格式示例：I1230 17:05:47.393491  484 http_helpers.go:974] ... ResponseID: Y8k0...
 */
export function parseAcpResponseTimestamps(
  logText: string,
  year: number,
  target: Map<string, number> = new Map()
): Map<string, number> {
  const re = /^[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.(\d+)\s+.*ResponseID:\s*([A-Za-z0-9_-]+)/
  for (const rawLine of logText.split('\n')) {
    if (!rawLine.includes('ResponseID:')) continue
    const m = rawLine.match(re)
    if (!m) continue
    const month = Number(m[1])
    const day = Number(m[2])
    const hour = Number(m[3])
    const minute = Number(m[4])
    const second = Number(m[5])
    const ms = Math.floor(Number(m[6].slice(0, 3).padEnd(3, '0')))
    const rid = m[7]
    const ts = new Date(year, month - 1, day, hour, minute, second, ms).getTime()
    if (Number.isFinite(ts) && !target.has(rid)) {
      target.set(rid, ts)
    }
  }
  return target
}

export type OpenCodeMessageData = {
  time?: {
    created?: number
    firstToken?: number
    streamed?: number
    completed?: number
  }
  model?: {
    id?: string
    providerID?: string
  }
  tokens?: {
    input?: number
    output?: number
    reasoning?: number
    cache?: {
      read?: number
      write?: number
    }
  }
  finish?: string
}

/**
 * 解析 OpenCode session_message (type = 'assistant') 数据。
 * 优先使用 streamed - firstToken 计算纯解码速率，同时统计 TTFT (firstToken - created)。
 */
export function parseOpenCodeMessages(
  messages: readonly OpenCodeMessageData[],
  includeReasoning: boolean,
  fallbackUpdatedAt = 0
): ParsedTranscriptMetrics {
  const samples: RateTurnSample[] = []
  let model: string | null = null
  let outputTokens = 0
  let rawOutputTokens = 0
  let reasoningTokens = 0
  let contextTokens = 0
  let inputTokens = 0
  let cacheReadTokens = 0
  let updatedAt = fallbackUpdatedAt

  for (const msg of messages) {
    if (msg.model?.id) {
      model = msg.model.id
    }
    const t = msg.time
    const msgEnd = t?.completed ?? t?.streamed ?? t?.created ?? 0
    if (msgEnd > updatedAt) updatedAt = msgEnd

    const tok = msg.tokens
    if (!tok) continue

    const out = typeof tok.output === 'number' && tok.output > 0 ? tok.output : 0
    const reason = typeof tok.reasoning === 'number' && tok.reasoning > 0 ? tok.reasoning : 0
    const inp = typeof tok.input === 'number' && tok.input > 0 ? tok.input : 0
    const cacheRead = typeof tok.cache?.read === 'number' && tok.cache.read > 0 ? tok.cache.read : 0
    const cacheWrite =
      typeof tok.cache?.write === 'number' && tok.cache.write > 0 ? tok.cache.write : 0
    const genTokens = includeReasoning ? out + reason : out

    rawOutputTokens += out
    reasoningTokens += reason
    outputTokens += genTokens
    inputTokens += inp
    cacheReadTokens += cacheRead
    if (inp + cacheRead + cacheWrite > 0) {
      contextTokens = inp + cacheRead + cacheWrite
    }

    if (genTokens <= 0 || !t) continue

    let durationMs = 0
    if (
      typeof t.streamed === 'number' &&
      typeof t.firstToken === 'number' &&
      t.streamed - t.firstToken >= 100
    ) {
      durationMs = t.streamed - t.firstToken
    } else if (
      typeof t.streamed === 'number' &&
      typeof t.created === 'number' &&
      t.streamed - t.created >= 100
    ) {
      durationMs = t.streamed - t.created
    } else if (
      typeof t.completed === 'number' &&
      typeof t.created === 'number' &&
      t.completed - t.created >= 100
    ) {
      durationMs = t.completed - t.created
    }

    if (durationMs < 100 || durationMs > MAX_TURN_DURATION_MS) continue

    const tokPerSec = genTokens / (durationMs / 1000)
    if (tokPerSec <= 0 || tokPerSec > MAX_REASONABLE_TOK_PER_SEC) continue

    const ttftMs =
      typeof t.firstToken === 'number' &&
      typeof t.created === 'number' &&
      t.firstToken > t.created &&
      t.firstToken - t.created < MAX_TURN_DURATION_MS
        ? t.firstToken - t.created
        : null

    samples.push({
      at: t.streamed ?? t.completed ?? t.created ?? updatedAt,
      outputTokens: genTokens,
      reasoningTokens: reason,
      inputTokens: inp,
      durationMs,
      tokPerSec: roundRate(tokPerSec),
      ttftMs,
      model: msg.model?.id ?? model
    })
  }

  return finalizeSamples(samples, {
    model,
    outputTokens,
    rawOutputTokens,
    reasoningTokens,
    contextTokens,
    inputTokens,
    cacheReadTokens,
    updatedAt
  })
}

/**
 * 通用 JSONL 解析器（兼容 Claude Code 与 Codex 本地会话日志）。
 */
export function parseGenericAgentJsonl(
  rawText: string,
  includeReasoning: boolean,
  fileMtimeMs = 0
): ParsedTranscriptMetrics {
  const samples: RateTurnSample[] = []
  let model: string | null = null
  let outputTokens = 0
  let rawOutputTokens = 0
  let reasoningTokens = 0
  let contextTokens = 0
  let inputTokens = 0
  let cacheReadTokens = 0
  let updatedAt = fileMtimeMs
  let prevEventMs: number | null = null
  let prevCumulativeOut = 0

  for (const rawLine of rawText.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const tsRaw = entry.timestamp ?? entry.created_at ?? entry.createdAt
    const tsMs =
      typeof tsRaw === 'number'
        ? tsRaw
        : typeof tsRaw === 'string'
          ? Date.parse(tsRaw)
          : NaN

    if (Number.isFinite(tsMs) && tsMs > updatedAt) {
      updatedAt = tsMs
    }

    // Claude Code: { type: 'assistant', message: { model, usage: { input_tokens, output_tokens, cache_read_input_tokens } }, timestamp }
    const message = entry.message as Record<string, unknown> | undefined
    const usage = (message?.usage ?? entry.usage) as Record<string, unknown> | undefined

    if (typeof message?.model === 'string') model = message.model
    else if (typeof entry.model === 'string') model = entry.model

    if (usage && typeof usage === 'object') {
      const out = Number(usage.output_tokens ?? usage.outputTokens ?? 0) || 0
      const reason =
        Number(usage.reasoning_tokens ?? usage.reasoning_output_tokens ?? usage.reasoningTokens ?? 0) ||
        0
      const inp = Number(usage.input_tokens ?? usage.inputTokens ?? 0) || 0
      const cache =
        Number(
          usage.cache_read_input_tokens ??
            usage.cached_input_tokens ??
            usage.cacheReadTokens ??
            0
        ) || 0

      if (inp + cache > 0) contextTokens = inp + cache

      if (out > 0 || reason > 0) {
        const genTokens = includeReasoning ? out + reason : out
        rawOutputTokens += out
        reasoningTokens += reason
        outputTokens += genTokens
        inputTokens += inp
        cacheReadTokens += cache

        if (prevEventMs !== null && Number.isFinite(tsMs)) {
          const durationMs = tsMs - prevEventMs
          if (durationMs >= 200 && durationMs <= MAX_TURN_DURATION_MS) {
            const rate = genTokens / (durationMs / 1000)
            if (rate > 0 && rate <= MAX_REASONABLE_TOK_PER_SEC) {
              samples.push({
                at: tsMs,
                outputTokens: genTokens,
                reasoningTokens: reason,
                inputTokens: inp,
                durationMs,
                tokPerSec: roundRate(rate),
                ttftMs: null,
                model
              })
            }
          }
        }
      }
    }

    // Codex token_count 事件: { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage / total_token_usage } } }
    const payload = entry.payload as Record<string, unknown> | undefined
    if (payload?.type === 'token_count') {
      const info = payload.info as Record<string, unknown> | undefined
      const last = info?.last_token_usage as Record<string, unknown> | undefined
      const total = info?.total_token_usage as Record<string, unknown> | undefined
      const totalOut = Number(total?.output_tokens ?? 0) || 0
      const deltaOut =
        Number(last?.output_tokens ?? 0) || Math.max(0, totalOut - prevCumulativeOut)
      const deltaReason = Number(last?.reasoning_output_tokens ?? 0) || 0
      const deltaIn = Number(last?.input_tokens ?? 0) || 0
      const deltaCache = Number(last?.cached_input_tokens ?? 0) || 0
      if (totalOut > prevCumulativeOut) prevCumulativeOut = totalOut
      if (deltaIn + deltaCache > 0) contextTokens = deltaIn + deltaCache

      const genTokens = includeReasoning ? deltaOut + deltaReason : deltaOut
      if (genTokens > 0) {
        rawOutputTokens += deltaOut
        reasoningTokens += deltaReason
        outputTokens += genTokens
        inputTokens += deltaIn
        cacheReadTokens += deltaCache
        if (prevEventMs !== null && Number.isFinite(tsMs)) {
          const durationMs = tsMs - prevEventMs
          if (durationMs >= 200 && durationMs <= MAX_TURN_DURATION_MS) {
            const rate = genTokens / (durationMs / 1000)
            if (rate > 0 && rate <= MAX_REASONABLE_TOK_PER_SEC) {
              samples.push({
                at: tsMs,
                outputTokens: genTokens,
                reasoningTokens: deltaReason,
                inputTokens: deltaIn,
                durationMs,
                tokPerSec: roundRate(rate),
                ttftMs: null,
                model
              })
            }
          }
        }
      }
    }

    if (Number.isFinite(tsMs)) {
      prevEventMs = tsMs
    }
  }

  return finalizeSamples(samples, {
    model,
    outputTokens,
    rawOutputTokens,
    reasoningTokens,
    contextTokens,
    inputTokens,
    cacheReadTokens,
    updatedAt
  })
}

export function selectCurrentConversation(
  conversations: readonly ConversationRate[],
  options: {
    focusedWorkspaceId: string | null
    activeSessionId?: string | null
    liveSessionIds: ReadonlySet<string>
    workingSessionIds: ReadonlySet<string>
    openTabSessionIds: ReadonlySet<string>
  }
): ConversationRate | null {
  // 1. 若已知 Orca 当前激活的精确会话 Tab，严格匹配该会话；若该会话尚无 token 数据则返回 null，绝不误报同工作区的其他对话
  if (options.activeSessionId) {
    const exact = conversations.find(
      (c) => c.id === options.activeSessionId || c.nativeId === options.activeSessionId
    )
    return exact ?? null
  }

  if (conversations.length === 0) return null

  const matchesId = (conv: ConversationRate, set: ReadonlySet<string>): boolean =>
    set.has(conv.id) || (conv.nativeId !== null && set.has(conv.nativeId))

  const hasRate = (conv: ConversationRate): boolean =>
    conv.latestTokPerSec !== null || conv.avgTokPerSec !== null

  const inFocusedWs = options.focusedWorkspaceId
    ? conversations.filter((c) => c.workspaceId === options.focusedWorkspaceId)
    : []

  const pickBest = (list: readonly ConversationRate[]): ConversationRate | null => {
    if (list.length === 0) return null
    const ranked = [...list].sort((a, b) => {
      const score = (c: ConversationRate): number => {
        let s = 0
        if (c.status === 'working' || matchesId(c, options.workingSessionIds)) s += 1000
        if (matchesId(c, options.liveSessionIds)) s += 300
        if (matchesId(c, options.openTabSessionIds)) s += 100
        if (hasRate(c)) s += 50
        return s
      }
      const diff = score(b) - score(a)
      if (diff !== 0) return diff
      return b.updatedAt - a.updatedAt
    })
    return ranked[0] ?? null
  }

  // 2. 未定位到具体会话 Tab 时，在当前工作区中优先选取正在运行 / 活跃 / 最新更新的对话
  if (inFocusedWs.length > 0) {
    const focused = pickBest(inFocusedWs)
    if (focused) return focused
  }

  // 3. 若当前工作区没有对话，回退全局最活跃/最近对话
  return pickBest(conversations)
}

export function buildStatusBarView(params: {
  current: ConversationRate | null
  conversations: readonly ConversationRate[]
  activeCount: number
  displayMode: DisplayMode
  showTotalTokens: boolean
  focusedWorkspaceId: string | null
  activeTabMeta?: { title: string | null; agent: string | null } | null
}): {
  text: string
  tooltip: string
  tone: RatesSnapshot['statusBarTone']
} {
  const {
    current,
    conversations,
    activeCount,
    displayMode,
    showTotalTokens,
    focusedWorkspaceId,
    activeTabMeta
  } = params

  if (!current) {
    const tabLabel = activeTabMeta?.agent
      ? `${agentDisplayName(activeTabMeta.agent)}${activeTabMeta.title ? ` · ${truncateText(activeTabMeta.title, 20)}` : ''}`
      : activeTabMeta?.title
        ? truncateText(activeTabMeta.title, 24)
        : null
    return {
      text: '— tok/s',
      tooltip: tabLabel
        ? `${tabLabel} · 暂无 Token 速率数据 · 点击切换模式`
        : '暂无对话 Token 速率数据 · 点击切换模式',
      tone: 'neutral'
    }
  }

  const primaryRate = current.latestTokPerSec ?? current.avgTokPerSec
  const isWorking = current.status === 'working'
  const dot = isWorking ? '● ' : ''
  const tokenSuffix =
    showTotalTokens && current.outputTokens > 0 ? ` · ${formatTokens(current.outputTokens)}` : ''

  let text: string
  switch (displayMode) {
    case 'latest':
      text = `${dot}${formatRate(current.latestTokPerSec ?? current.avgTokPerSec)}${tokenSuffix}`
      break
    case 'average':
      text = `${dot}均 ${formatRate(current.avgTokPerSec ?? current.latestTokPerSec)}${tokenSuffix}`
      break
    case 'compact':
      text = `${dot}${formatRate(primaryRate, true)}`
      break
    case 'fleet': {
      const fleetNote =
        activeCount > 0 ? `${activeCount}活跃` : `${conversations.length}对话`
      text = `${dot}${formatRate(primaryRate)} · ${fleetNote}`
      break
    }
    case 'current':
    default: {
      const latestText = formatRate(primaryRate)
      if (
        current.avgTokPerSec !== null &&
        current.latestTokPerSec !== null &&
        Math.abs(current.avgTokPerSec - current.latestTokPerSec) >= 0.5
      ) {
        const avgNum =
          current.avgTokPerSec >= 100
            ? Math.round(current.avgTokPerSec).toString()
            : current.avgTokPerSec.toFixed(1)
        text = `${dot}${latestText} · 均 ${avgNum}${tokenSuffix}`
      } else {
        text = `${dot}${latestText}${tokenSuffix}`
      }
      break
    }
  }

  // Host API 限制 statusBar text <= 64 字符
  text = truncateText(text, 64)

  let tone: RatesSnapshot['statusBarTone'] = 'neutral'
  if (isWorking) {
    tone = 'accent'
  } else if (primaryRate !== null && primaryRate >= 80) {
    tone = 'success'
  } else if (primaryRate !== null && primaryRate > 0 && primaryRate < 15) {
    tone = 'warning'
  }

  // 组装精简的单行悬停 tooltip（Orca 状态栏 tooltip 为单行气泡，控制在 ~85 字符内避免拉成超长横条）
  const parts: string[] = []
  const isCrossWs = Boolean(
    focusedWorkspaceId && current.workspaceId && current.workspaceId !== focusedWorkspaceId
  )
  if (isCrossWs) {
    parts.push(truncateText(current.title || agentDisplayName(current.agent), 16))
  } else if (current.model) {
    parts.push(truncateText(current.model, 24))
  } else {
    parts.push(agentDisplayName(current.agent))
  }

  if (current.peakTokPerSec !== null) {
    parts.push(`峰 ${formatRate(current.peakTokPerSec, true)}`)
  }
  if (current.avgTtftMs !== null) {
    parts.push(`TTFT ${formatTtft(current.avgTtftMs)}`)
  }
  if (current.contextTokens > 0) {
    parts.push(`上下文 ${formatTokens(current.contextTokens)}`)
  }
  if (current.outputTokens > 0) {
    parts.push(`出 ${formatTokens(current.outputTokens)}`)
  }
  parts.push('点击切换模式')

  const tooltip = truncateText(parts.join(' · '), 96)

  return { text, tooltip, tone }
}

export function createEmptySnapshot(
  displayMode: DisplayMode,
  includeReasoning: boolean,
  showTotalTokens: boolean
): RatesSnapshot {
  return {
    updatedAt: Date.now(),
    focusedWorkspaceId: null,
    focusedWorkspaceName: null,
    currentConversationId: null,
    activeCount: 0,
    statusBarText: '— tok/s',
    statusBarTooltip: '正在采集对话 Token 速率…',
    statusBarTone: 'neutral',
    displayMode,
    includeReasoning,
    showTotalTokens,
    conversations: []
  }
}

export function sourceLabel(source: RateSource): string {
  switch (source) {
    case 'antigravity':
      return 'Antigravity 日志'
    case 'opencode':
      return 'OpenCode 数据库'
    case 'claude':
      return 'Claude 日志'
    case 'codex':
      return 'Codex 日志'
    case 'orca-history':
      return 'Orca 会话历史'
  }
}
