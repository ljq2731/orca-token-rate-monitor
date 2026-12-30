import { defineCheck } from 'orca/testing'

const NOW = 1_760_000_000_000

const SEEDED_CONVERSATIONS = [
  {
    id: 'sess-agy-1',
    nativeId: 'conv-demo-antigravity-001',
    title: 'Implement status bar token rate',
    agent: 'antigravity',
    model: 'gemini-4-neon-high',
    workspaceId: 'ws-a',
    workspaceName: 'demo-plugin',
    status: 'working',
    latestTokPerSec: 86.4,
    avgTokPerSec: 72.1,
    peakTokPerSec: 96.5,
    avgTtftMs: null,
    lastTtftMs: null,
    outputTokens: 3240,
    rawOutputTokens: 3240,
    reasoningTokens: 0,
    contextTokens: 77900,
    inputTokens: 26500,
    cacheReadTokens: 51400,
    totalTokens: 81140,
    turns: 6,
    updatedAt: NOW - 5_000,
    source: 'antigravity',
    recentTurns: [
      {
        at: NOW - 45_000,
        outputTokens: 355,
        reasoningTokens: 0,
        inputTokens: 2797,
        durationMs: 6000,
        tokPerSec: 59.2,
        ttftMs: null,
        model: 'gemini-4-neon-high'
      },
      {
        at: NOW - 5_000,
        outputTokens: 432,
        reasoningTokens: 0,
        inputTokens: 4200,
        durationMs: 5000,
        tokPerSec: 86.4,
        ttftMs: null,
        model: 'gemini-4-neon-high'
      }
    ]
  },
  {
    id: 'sess-oc-2',
    nativeId: 'ses_demo_opencode_002',
    title: 'Refactor API router',
    agent: 'opencode',
    model: 'kimi-k3.2-flash',
    workspaceId: 'ws-b',
    workspaceName: 'web-app',
    status: 'done',
    latestTokPerSec: 147.8,
    avgTokPerSec: 138.4,
    peakTokPerSec: 182.0,
    avgTtftMs: 4200,
    lastTtftMs: 3800,
    outputTokens: 77239,
    rawOutputTokens: 29677,
    reasoningTokens: 47562,
    contextTokens: 280270,
    inputTokens: 5148,
    cacheReadTokens: 3910400,
    totalTokens: 3992787,
    turns: 12,
    updatedAt: NOW - 60_000,
    source: 'opencode',
    recentTurns: []
  }
]

export default defineCheck({
  empty: {
    storage: { __mockConversations: [] },
    results: {
      'workspace.readContext': null,
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: [] },
      'agent.listSessions': { sessions: [], truncated: false },
      'statusBar.update': { ok: true }
    }
  },
  active: {
    storage: { __mockConversations: SEEDED_CONVERSATIONS },
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-a',
        branch: '',
        displayName: 'demo-plugin',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-a',
            kind: 'folder',
            name: 'demo-plugin',
            path: '/workspace/demo-plugin',
            branch: null,
            hostId: 'local'
          },
          {
            id: 'ws-b',
            kind: 'worktree',
            name: 'web-app',
            path: '/workspace/web-app',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'agents.list': {
        agents: [
          {
            terminalId: null,
            title: 'Antigravity',
            agent: 'antigravity',
            state: 'working',
            stateStartedAt: NOW - 5_000,
            sessionId: 'sess-agy-1'
          }
        ]
      },
      'agent.listSessions': { sessions: [], truncated: false },
      'statusBar.update': { ok: true }
    }
  }
})
