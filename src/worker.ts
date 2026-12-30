import type { Disposable, OrcaWorkerApi } from 'orca/worker'

import {
  buildWorkspaceLookup,
  LocalRateCollector,
  type ActiveTabFocus,
  type HostAgentInfo,
  type HostSessionInfo
} from './collectors.ts'
import {
  buildStatusBarView,
  createEmptySnapshot,
  DISPLAY_MODE_LABELS,
  nextDisplayMode,
  normalizeDisplayMode,
  selectCurrentConversation
} from './metrics.ts'
import type { ConversationRate, DisplayMode, RatesSnapshot } from './protocol.ts'

const STATUS_BAR_ITEM_ID = 'token-rate'
const MOCK_CONVERSATIONS_STORAGE_KEY = '__mockConversations'

type PluginSettings = {
  displayMode: DisplayMode
  pollIntervalSec: number
  includeReasoning: boolean
  showTotalTokens: boolean
}

let activeCleanup: (() => void) | null = null

async function readSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  try {
    const raw = await orca.settings.get()
    const pollRaw = typeof raw.pollIntervalSec === 'number' ? raw.pollIntervalSec : 2
    const pollIntervalSec = Math.min(30, Math.max(1, Math.round(pollRaw)))
    return {
      displayMode: normalizeDisplayMode(raw.displayMode),
      pollIntervalSec,
      includeReasoning: typeof raw.includeReasoning === 'boolean' ? raw.includeReasoning : true,
      showTotalTokens: typeof raw.showTotalTokens === 'boolean' ? raw.showTotalTokens : true
    }
  } catch {
    return {
      displayMode: 'current',
      pollIntervalSec: 2,
      includeReasoning: true,
      showTotalTokens: true
    }
  }
}

function isConversationRateList(value: unknown): value is ConversationRate[] {
  return Array.isArray(value)
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  // 清理潜在遗留实例
  activeCleanup?.()

  const collector = new LocalRateCollector()
  const disposables: Disposable[] = []

  let currentSettings = await readSettings(orca)
  let latestSnapshot: RatesSnapshot = createEmptySnapshot(
    currentSettings.displayMode,
    currentSettings.includeReasoning,
    currentSettings.showTotalTokens
  )
  let focusedWorkspaceId: string | null = null
  let focusedWorkspaceName: string | null = null
  let lastStatusBarKey = ''
  let lastProfileStateVersion: string | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let focusWatchTimer: ReturnType<typeof setInterval> | null = null
  let inFlight: Promise<RatesSnapshot> | null = null
  let disposed = false

  // 记录实时收到的 agent.status.changed 中的 working 会话
  const workingByEvent = new Map<string, number>()

  async function updateStatusBar(snapshot: RatesSnapshot): Promise<void> {
    if (disposed || !orca.host.has('statusBar.update')) return
    const key = `${snapshot.statusBarText}\u0000${snapshot.statusBarTooltip}\u0000${snapshot.statusBarTone}`
    if (key === lastStatusBarKey) return
    lastStatusBarKey = key

    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        text: snapshot.statusBarText,
        tooltip: snapshot.statusBarTooltip,
        tone: snapshot.statusBarTone,
        icon: 'zap',
        visible: true
      })
    } catch (err) {
      orca.log(`statusBar.update failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async function collectSnapshot(): Promise<RatesSnapshot> {
    const now = Date.now()

    // 读取聚焦工作区与工作区列表
    let ctxWorkspaceId = focusedWorkspaceId
    let ctxWorkspaceName = focusedWorkspaceName
    try {
      const ctx = await orca.host.call('workspace.readContext')
      ctxWorkspaceId = ctx?.workspaceId ?? null
      ctxWorkspaceName = ctx?.displayName ?? null
      focusedWorkspaceId = ctxWorkspaceId
      focusedWorkspaceName = ctxWorkspaceName
    } catch {
      // 忽略无聚焦工作区或短暂不可用
    }

    let workspaceRows: { id: string; name: string; path: string }[] = []
    if (orca.host.has('workspace.list')) {
      try {
        const res = await orca.host.call('workspace.list')
        workspaceRows = res.workspaces.map((w) => ({ id: w.id, name: w.name, path: w.path }))
      } catch {
        // ignore
      }
    }
    const workspaceLookup = buildWorkspaceLookup(workspaceRows)

    let hostAgents: HostAgentInfo[] = []
    if (orca.host.has('agents.list')) {
      try {
        const res = await orca.host.call('agents.list')
        hostAgents = res.agents
      } catch {
        // ignore
      }
    }

    let hostSessions: HostSessionInfo[] = []
    if (orca.host.has('agent.listSessions')) {
      try {
        const res = await orca.host.call('agent.listSessions', { limit: 100 })
        hostSessions = res.sessions
      } catch {
        // ignore
      }
    }

    // 检查是否存在测试/检查注入的模拟会话
    let mockConversations: ConversationRate[] | null = null
    try {
      const seeded = await orca.storage.get(MOCK_CONVERSATIONS_STORAGE_KEY)
      if (isConversationRateList(seeded)) {
        mockConversations = seeded
      }
    } catch {
      // ignore
    }

    let conversations: ConversationRate[]
    let liveSessionIds = new Set<string>()
    let openTabSessionIds = new Set<string>()
    let activeFocus: ActiveTabFocus = {
      workspaceId: ctxWorkspaceId,
      tabId: null,
      sessionId: null,
      tabTitle: null,
      tabAgent: null
    }

    if (mockConversations !== null) {
      conversations = mockConversations.map((c) => ({ ...c }))
      try {
        const mockActiveId = await orca.storage.get('__mockActiveSessionId')
        if (typeof mockActiveId === 'string' && mockActiveId.length > 0) {
          activeFocus.sessionId = mockActiveId
        }
      } catch {
        // ignore
      }
      for (const a of hostAgents) {
        if (!a.sessionId) continue
        const found = conversations.find((c) => c.id === a.sessionId || c.nativeId === a.sessionId)
        if (found) found.status = a.state
      }
      conversations.sort((a, b) => b.updatedAt - a.updatedAt)
    } else {
      const collected = await collector.collectAll({
        workspaces: workspaceLookup,
        hostSessions,
        hostAgents,
        focusedWorkspaceId: ctxWorkspaceId,
        includeReasoning: currentSettings.includeReasoning,
        now
      })
      conversations = collected.conversations
      liveSessionIds = collected.liveSessionIds
      openTabSessionIds = collected.openTabSessionIds
      activeFocus = collected.activeFocus
      lastProfileStateVersion = collector.getProfileStateVersion()
    }

    const effectiveWorkspaceId = activeFocus.workspaceId ?? ctxWorkspaceId
    const effectiveWorkspaceName =
      (effectiveWorkspaceId ? workspaceLookup.byId.get(effectiveWorkspaceId)?.name : null) ??
      ctxWorkspaceName

    const workingSessionIds = new Set<string>()
    for (const a of hostAgents) {
      if (a.state === 'working' && a.sessionId) {
        workingSessionIds.add(a.sessionId)
      }
    }
    // 清理超过 10 分钟未刷新的事件态
    for (const [sid, ts] of workingByEvent.entries()) {
      if (now - ts > 10 * 60 * 1000) {
        workingByEvent.delete(sid)
      } else {
        workingSessionIds.add(sid)
        const match = conversations.find((c) => c.id === sid || c.nativeId === sid)
        if (match) match.status = 'working'
      }
    }

    const activeCount = conversations.filter((c) => c.status === 'working').length
    const current = selectCurrentConversation(conversations, {
      focusedWorkspaceId: effectiveWorkspaceId,
      activeSessionId: activeFocus.sessionId,
      liveSessionIds,
      workingSessionIds,
      openTabSessionIds
    })

    const bar = buildStatusBarView({
      current,
      conversations,
      activeCount,
      displayMode: currentSettings.displayMode,
      showTotalTokens: currentSettings.showTotalTokens,
      focusedWorkspaceId: effectiveWorkspaceId,
      activeTabMeta: activeFocus.sessionId
        ? { title: activeFocus.tabTitle, agent: activeFocus.tabAgent }
        : null
    })

    const snapshot: RatesSnapshot = {
      updatedAt: now,
      focusedWorkspaceId: effectiveWorkspaceId,
      focusedWorkspaceName: effectiveWorkspaceName,
      currentConversationId: current?.id ?? null,
      activeCount,
      statusBarText: bar.text,
      statusBarTooltip: bar.tooltip,
      statusBarTone: bar.tone,
      displayMode: currentSettings.displayMode,
      includeReasoning: currentSettings.includeReasoning,
      showTotalTokens: currentSettings.showTotalTokens,
      conversations
    }

    latestSnapshot = snapshot
    await updateStatusBar(snapshot)
    if (!disposed) {
      orca.panels.post('rates.updated', snapshot)
    }
    return snapshot
  }

  function refresh(): Promise<RatesSnapshot> {
    if (inFlight) return inFlight
    inFlight = collectSnapshot().finally(() => {
      inFlight = null
    })
    return inFlight
  }

  function restartPolling(): void {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (focusWatchTimer) {
      clearInterval(focusWatchTimer)
      focusWatchTimer = null
    }
    if (disposed) return
    const ms = Math.max(1000, currentSettings.pollIntervalSec * 1000)
    pollTimer = setInterval(() => {
      void refresh()
    }, ms)
    // 不阻止测试环境 Node 进程自然退出
    if (typeof pollTimer === 'object' && pollTimer !== null && 'unref' in pollTimer) {
      ;(pollTimer as { unref(): void }).unref()
    }

    // 400ms 极轻量 stat 检查 profile-state.db / -wal 变化：同一工作区内切换会话 Tab 时立刻刷新状态栏
    focusWatchTimer = setInterval(() => {
      if (disposed || inFlight) return
      const nextVersion = collector.getProfileStateVersion()
      if (nextVersion && nextVersion !== lastProfileStateVersion) {
        lastProfileStateVersion = nextVersion
        void refresh()
      }
    }, 400)
    if (typeof focusWatchTimer === 'object' && focusWatchTimer !== null && 'unref' in focusWatchTimer) {
      ;(focusWatchTimer as { unref(): void }).unref()
    }
  }

  // 注册事件监听：切换工作区或 Agent 状态变化时立即更新底部状态栏
  disposables.push(
    orca.events.on('workspace.changed', async (payload) => {
      focusedWorkspaceId = payload.context?.workspaceId ?? null
      focusedWorkspaceName = payload.context?.displayName ?? null
      await refresh()
    })
  )

  disposables.push(
    orca.events.on('agent.status.changed', async (payload) => {
      if (payload.sessionId) {
        if (payload.state === 'working') {
          workingByEvent.set(payload.sessionId, payload.receivedAt || Date.now())
        } else {
          workingByEvent.delete(payload.sessionId)
        }
      }
      await refresh()
    })
  )

  // 监听设置变更
  disposables.push(
    orca.settings.onDidChange(async () => {
      const prevInterval = currentSettings.pollIntervalSec
      currentSettings = await readSettings(orca)
      if (currentSettings.pollIntervalSec !== prevInterval) {
        restartPolling()
      }
      await refresh()
    })
  )

  // 注册状态栏点击命令（切换显示模式）与刷新命令
  disposables.push(
    orca.commands.register('token-rate-monitor.cycle-mode', async () => {
      const next = nextDisplayMode(currentSettings.displayMode)
      currentSettings = { ...currentSettings, displayMode: next }
      try {
        await orca.settings.set('displayMode', next)
      } catch {
        // 即使写入失败也先更新内存视图
      }
      const snap = await refresh()
      return `状态栏模式已切换为「${DISPLAY_MODE_LABELS[next]}」：${snap.statusBarText}`
    })
  )

  disposables.push(
    orca.commands.register('token-rate-monitor.refresh', async () => {
      const snap = await refresh()
      return `已刷新 ${snap.conversations.length} 个对话：${snap.statusBarText}`
    })
  )

  // 注册 Panel 请求处理器
  disposables.push(
    orca.panels.handle('rates.snapshot', async () => {
      if (latestSnapshot.conversations.length === 0) {
        return await refresh()
      }
      return latestSnapshot
    })
  )

  disposables.push(
    orca.panels.handle('rates.refresh', async () => {
      return await refresh()
    })
  )

  disposables.push(
    orca.panels.handle('rates.setDisplayMode', async ({ mode }) => {
      const next = normalizeDisplayMode(mode)
      currentSettings = { ...currentSettings, displayMode: next }
      try {
        await orca.settings.set('displayMode', next)
      } catch {
        // ignore
      }
      return await refresh()
    })
  )

  disposables.push(
    orca.panels.handle('rates.setIncludeReasoning', async ({ includeReasoning }) => {
      currentSettings = { ...currentSettings, includeReasoning: Boolean(includeReasoning) }
      try {
        await orca.settings.set('includeReasoning', currentSettings.includeReasoning)
      } catch {
        // ignore
      }
      return await refresh()
    })
  )

  activeCleanup = () => {
    disposed = true
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (focusWatchTimer) {
      clearInterval(focusWatchTimer)
      focusWatchTimer = null
    }
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // ignore
      }
    }
    disposables.length = 0
  }

  await refresh()
  restartPolling()
}

export function deactivate(): void {
  activeCleanup?.()
  activeCleanup = null
}
