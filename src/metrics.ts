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
  tool_calls?: unknown[]
}

/**
 * 解析 Antigravity 的 transcript.jsonl。
 * - 当 PLANNER_RESPONSE 包含工具调用（紧随若干非 PLANNER_RESPONSE / 非 USER_INPUT 的步骤）时，
 *   模型会流式逐个发出工具参数，最后一个连续工具步骤的 created_at 即为该轮生成完成的时刻；
 * - 当它是文件末尾的最终文本回复（无后续步骤）且有合法 fileMtimeMs 时，取 fileMtimeMs - created_at；
 * - 不将后续 USER_INPUT 的时间作为模型耗时（避免把用户思考间隔算入生成时间）。
 */
export function parseAntigravityTranscript(
  rawText: string,
  fileMtimeMs?: number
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

    if (out <= 0 || !Number.isFinite(createdMs)) continue

    // 扫描紧跟在当前 PLANNER_RESPONSE 之后的连续工具步骤，取最后一个工具步骤的 created_at
    let endMs = NaN
    let sawNextPlannerOrUser = false
    for (let j = i + 1; j < steps.length; j += 1) {
      const nextStep = steps[j]
      if (nextStep.type === 'PLANNER_RESPONSE' || nextStep.type === 'USER_INPUT') {
        sawNextPlannerOrUser = true
        break
      }
      const nextMs =
        typeof nextStep.created_at === 'string' ? Date.parse(nextStep.created_at) : NaN
      if (Number.isFinite(nextMs) && nextMs >= createdMs) {
        endMs = nextMs
      }
    }

    // 若为文件末尾无后续工具步骤的最终回复，用 fileMtimeMs 作为结束时刻
    if (
      !Number.isFinite(endMs) &&
      !sawNextPlannerOrUser &&
      typeof fileMtimeMs === 'number' &&
      Number.isFinite(fileMtimeMs) &&
      fileMtimeMs > createdMs
    ) {
      endMs = fileMtimeMs
    }

    if (!Number.isFinite(endMs)) continue

    let durationMs = endMs - createdMs
    // transcript.jsonl created_at 为秒级精度；若同秒完成且输出量足够，按 1s 下界处理，否则跳过瞬时失真样本
    if (durationMs === 0) {
      if (out >= 30) {
        durationMs = 1000
      } else {
        continue
      }
    }

    if (durationMs < 250 || durationMs > MAX_TURN_DURATION_MS) continue

    const tokPerSec = out / (durationMs / 1000)
    if (tokPerSec <= 0 || tokPerSec > MAX_REASONABLE_TOK_PER_SEC) continue

    samples.push({
      at: endMs,
      outputTokens: out,
      reasoningTokens: 0,
      inputTokens: inp,
      durationMs,
      tokPerSec: roundRate(tokPerSec),
      ttftMs: null,
      model: step.model ?? model
    })
  }

  return finalizeSamples(samples, {
    model,
    outputTokens,
    rawOutputTokens: outputTokens,
    reasoningTokens: 0,
    inputTokens,
    cacheReadTokens,
    updatedAt
  })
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
    const genTokens = includeReasoning ? out + reason : out

    rawOutputTokens += out
    reasoningTokens += reason
    outputTokens += genTokens
    inputTokens += inp
    cacheReadTokens += cacheRead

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
    inputTokens,
    cacheReadTokens,
    updatedAt
  })
}

export function selectCurrentConversation(
  conversations: readonly ConversationRate[],
  options: {
    focusedWorkspaceId: string | null
    liveSessionIds: ReadonlySet<string>
    workingSessionIds: ReadonlySet<string>
    openTabSessionIds: ReadonlySet<string>
  }
): ConversationRate | null {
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

  // 1. 当前工作区中优先选取正在运行 / 活跃 / 最新更新的对话
  if (inFocusedWs.length > 0) {
    const focused = pickBest(inFocusedWs)
    if (focused) return focused
  }

  // 2. 若当前工作区没有对话，回退全局最活跃/最近对话
  return pickBest(conversations)
}

export function buildStatusBarView(params: {
  current: ConversationRate | null
  conversations: readonly ConversationRate[]
  activeCount: number
  displayMode: DisplayMode
  showTotalTokens: boolean
  focusedWorkspaceId: string | null
}): {
  text: string
  tooltip: string
  tone: RatesSnapshot['statusBarTone']
} {
  const { current, conversations, activeCount, displayMode, showTotalTokens, focusedWorkspaceId } =
    params

  if (!current) {
    return {
      text: '— tok/s',
      tooltip: '暂无对话 Token 速率数据（打开任意对话后自动显示，点击切换显示模式）',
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

  // 组装悬停 tooltip（Host API 限制 <= 256 字符）
  const lines: string[] = []
  const agentTag = agentDisplayName(current.agent)
  const crossWs =
    focusedWorkspaceId && current.workspaceId && current.workspaceId !== focusedWorkspaceId
      ? ' [其他工作区]'
      : ''
  lines.push(`[${agentTag}] ${truncateText(current.title || '未命名对话', 28)}${crossWs}`)
  if (current.model) {
    lines.push(`模型: ${truncateText(current.model, 36)}`)
  }
  const rateParts = [`最新 ${formatRate(current.latestTokPerSec)}`]
  if (current.avgTokPerSec !== null) rateParts.push(`均值 ${formatRate(current.avgTokPerSec)}`)
  if (current.peakTokPerSec !== null) rateParts.push(`峰值 ${formatRate(current.peakTokPerSec)}`)
  lines.push(`速率: ${rateParts.join(' | ')}`)

  const tokParts = [`输出 ${formatTokens(current.outputTokens)}`]
  if (current.reasoningTokens > 0) tokParts.push(`推理 ${formatTokens(current.reasoningTokens)}`)
  if (current.inputTokens > 0) tokParts.push(`输入 ${formatTokens(current.inputTokens)}`)
  if (current.avgTtftMs !== null) tokParts.push(`TTFT ${formatTtft(current.avgTtftMs)}`)
  lines.push(`用量: ${tokParts.join(' · ')}`)

  const others = conversations
    .filter((c) => c.id !== current.id && (c.latestTokPerSec !== null || c.avgTokPerSec !== null))
    .slice(0, 2)
  if (others.length > 0) {
    const brief = others
      .map(
        (c) =>
          `${truncateText(c.title, 12)} ${formatRate(c.latestTokPerSec ?? c.avgTokPerSec, true)}`
      )
      .join(' / ')
    lines.push(`近期: ${brief}`)
  }

  lines.push(`模式: ${DISPLAY_MODE_LABELS[displayMode]}（点击切换）`)

  let tooltip = lines.join('\n')
  if (tooltip.length > 256) {
    tooltip = truncateText(tooltip, 256)
  }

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
