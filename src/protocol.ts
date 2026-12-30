// Panel <-> Worker 共享类型与通信协议

export type DisplayMode = 'current' | 'latest' | 'average' | 'compact' | 'fleet'

export type ConversationStatus = 'working' | 'waiting' | 'blocked' | 'done' | 'idle'

export type RateSource = 'antigravity' | 'opencode' | 'claude' | 'codex' | 'orca-history'

export type RateTurnSample = {
  at: number
  outputTokens: number
  reasoningTokens: number
  inputTokens: number
  durationMs: number
  tokPerSec: number
  ttftMs: number | null
  model: string | null
}

export type ConversationRate = {
  id: string
  nativeId: string | null
  title: string
  agent: string
  model: string | null
  workspaceId: string | null
  workspaceName: string | null
  status: ConversationStatus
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
  source: RateSource
  recentTurns: RateTurnSample[]
}

export type RatesSnapshot = {
  updatedAt: number
  focusedWorkspaceId: string | null
  focusedWorkspaceName: string | null
  currentConversationId: string | null
  activeCount: number
  statusBarText: string
  statusBarTooltip: string
  statusBarTone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  displayMode: DisplayMode
  includeReasoning: boolean
  showTotalTokens: boolean
  conversations: ConversationRate[]
}

declare module 'orca' {
  interface PluginRequests {
    'rates.snapshot': { output: RatesSnapshot }
    'rates.refresh': { output: RatesSnapshot }
    'rates.setDisplayMode': { input: { mode: DisplayMode }; output: RatesSnapshot }
    'rates.setIncludeReasoning': { input: { includeReasoning: boolean }; output: RatesSnapshot }
  }
  interface PluginPanelEvents {
    'rates.updated': RatesSnapshot
  }
}
