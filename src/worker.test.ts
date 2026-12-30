import { assert, mockHost, mountWorker, test } from 'orca/testing'

import {
  buildStatusBarView,
  parseAntigravityTranscript,
  parseGenericAgentJsonl,
  parseOpenCodeMessages
} from './metrics.ts'
import type { ConversationRate } from './protocol.ts'
import * as main from './worker.ts'

const NOW = 1_760_000_000_000

const SAMPLE_CONVERSATIONS: ConversationRate[] = [
  {
    id: 'sess-agy-1',
    nativeId: 'conv-demo-antigravity-001',
    title: 'Implement status bar token rate',
    agent: 'antigravity',
    model: 'gemini-4-neon-high',
    workspaceId: 'ws-a',
    workspaceName: 'demo-plugin',
    status: 'done',
    latestTokPerSec: 64.8,
    avgTokPerSec: 58.2,
    peakTokPerSec: 93.8,
    avgTtftMs: null,
    lastTtftMs: null,
    outputTokens: 3240,
    rawOutputTokens: 3240,
    reasoningTokens: 0,
    inputTokens: 26500,
    cacheReadTokens: 51400,
    totalTokens: 81140,
    turns: 4,
    updatedAt: NOW - 15_000,
    source: 'antigravity',
    recentTurns: [
      {
        at: NOW - 15_000,
        outputTokens: 324,
        reasoningTokens: 0,
        inputTokens: 16062,
        durationMs: 5000,
        tokPerSec: 64.8,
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
    inputTokens: 5148,
    cacheReadTokens: 3910400,
    totalTokens: 3992787,
    turns: 12,
    updatedAt: NOW - 60_000,
    source: 'opencode',
    recentTurns: [
      {
        at: NOW - 60_000,
        outputTokens: 14107,
        reasoningTokens: 4396,
        inputTokens: 206,
        durationMs: 95427,
        tokPerSec: 147.8,
        ttftMs: 8864,
        model: 'kimi-k3.2-flash'
      }
    ]
  }
]

test('parseAntigravityTranscript computes per-turn and average token rates accurately', () => {
  const lines = [
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-30T03:40:36Z',
      model: 'gemini-4-neon-high',
      input_tokens: 16062,
      cache_read_tokens: 0,
      output_tokens: 324
    }),
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      created_at: '2026-12-30T03:40:41Z'
    }),
    JSON.stringify({
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-30T03:40:43Z',
      model: 'gemini-4-neon-high',
      input_tokens: 2797,
      cache_read_tokens: 14653,
      output_tokens: 1000
    }),
    // 多个并行工具调用：耗时应按最后一个工具步骤 created_at (03:40:53Z) 计算，而非第一个 (03:40:45Z)
    JSON.stringify({
      step_index: 4,
      type: 'GENERIC',
      created_at: '2026-12-30T03:40:45Z'
    }),
    JSON.stringify({
      step_index: 5,
      type: 'GENERIC',
      created_at: '2026-12-30T03:40:53Z'
    }),
    JSON.stringify({
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-30T03:41:00Z',
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 5000,
      output_tokens: 400
    })
  ].join('\n')

  const mtimeMs = Date.parse('2026-12-30T03:41:05.000Z')
  const metrics = parseAntigravityTranscript(lines, mtimeMs)

  assert.equal(metrics.model, 'gemini-4-neon-high')
  assert.equal(metrics.turns, 3)
  assert.equal(metrics.outputTokens, 324 + 1000 + 400)
  assert.equal(metrics.peakTokPerSec, 100)
  assert.equal(metrics.latestTokPerSec, 80)
  assert.equal(metrics.avgTokPerSec, 86.2)
})

test('parseOpenCodeMessages uses streamed - firstToken and respects includeReasoning', () => {
  const msgs = [
    {
      time: { created: 1000, firstToken: 3000, streamed: 13000, completed: 15000 },
      model: { id: 'deepseek-v4.1-flash' },
      tokens: { input: 3000, output: 500, reasoning: 1000, cache: { read: 100000 } }
    }
  ]

  const withReasoning = parseOpenCodeMessages(msgs, true)
  assert.equal(withReasoning.latestTokPerSec, 150)
  assert.equal(withReasoning.avgTokPerSec, 150)
  assert.equal(withReasoning.avgTtftMs, 2000)
  assert.equal(withReasoning.outputTokens, 1500)

  const withoutReasoning = parseOpenCodeMessages(msgs, false)
  assert.equal(withoutReasoning.latestTokPerSec, 50)
  assert.equal(withoutReasoning.outputTokens, 500)
})

test('parseGenericAgentJsonl parses Claude-style usage entries', () => {
  const lines = [
    JSON.stringify({ type: 'user', timestamp: '2026-12-30T03:00:00.000Z' }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-30T03:00:10.000Z',
      message: {
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 1200, output_tokens: 600, cache_read_input_tokens: 8000 }
      }
    })
  ].join('\n')

  const metrics = parseGenericAgentJsonl(lines, true)
  assert.equal(metrics.model, 'claude-sonnet-4-6')
  assert.equal(metrics.latestTokPerSec, 60)
  assert.equal(metrics.outputTokens, 600)
})

test('buildStatusBarView enforces length caps across all display modes', () => {
  for (const mode of ['current', 'latest', 'average', 'compact', 'fleet'] as const) {
    const view = buildStatusBarView({
      current: SAMPLE_CONVERSATIONS[0],
      conversations: SAMPLE_CONVERSATIONS,
      activeCount: 1,
      displayMode: mode,
      showTotalTokens: true,
      focusedWorkspaceId: 'ws-a'
    })
    assert.ok(view.text.length > 0 && view.text.length <= 64, `mode ${mode} text too long`)
    assert.ok(view.tooltip.length > 0 && view.tooltip.length <= 96, `mode ${mode} tooltip too long`)
    assert.ok(!view.tooltip.includes('\n'), `mode ${mode} tooltip should stay single-line`)
  }
})

test('worker updates status bar on startup, workspace switch, agent working, and cycle-mode', async () => {
  let focusedWs: { workspaceId: string; branch: string; displayName: string; terminals: [] } = {
    workspaceId: 'ws-a',
    branch: 'main',
    displayName: 'demo-plugin',
    terminals: []
  }

  const host = mockHost({
    storage: { __mockConversations: SAMPLE_CONVERSATIONS },
    settings: { displayMode: 'current', pollIntervalSec: 30, includeReasoning: true, showTotalTokens: true },
    results: {
      'workspace.readContext': () => focusedWs,
      'workspace.list': () => ({
        workspaces: [
          { id: 'ws-a', kind: 'folder', name: 'demo-plugin', path: '/workspace/demo-plugin', branch: null, hostId: 'local' },
          { id: 'ws-b', kind: 'worktree', name: 'web-app', path: '/workspace/web-app', branch: 'main', hostId: 'local' }
        ],
        truncated: false
      }),
      'agents.list': () => ({ agents: [] }),
      'agent.listSessions': () => ({ sessions: [], truncated: false }),
      'statusBar.update': () => ({ ok: true })
    }
  })

  const worker = await mountWorker(main, { host })

  const initialCalls = worker.host.callsOf('statusBar.update') as { id: string; text: string; tone: string }[]
  assert.ok(initialCalls.length >= 1)
  assert.equal(initialCalls[0].id, 'token-rate')
  assert.match(initialCalls[0].text, /64\.8 tok\/s/)

  // 切换到工作区 ws-b，状态栏立即切换为 OpenCode 对话的 148 tok/s
  focusedWs = { workspaceId: 'ws-b', branch: 'main', displayName: 'web-app', terminals: [] }
  await worker.emit('workspace.changed', { context: focusedWs })

  const afterSwitch = worker.host.callsOf('statusBar.update') as { text: string; tone: string }[]
  const latestSwitch = afterSwitch[afterSwitch.length - 1]
  assert.match(latestSwitch.text, /148 tok\/s/)
  assert.equal(latestSwitch.tone, 'success')

  // 收到 agent.status.changed (working)，状态栏高亮为 accent 且带 ● 指示
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-b',
    paneKey: 'pane-1',
    state: 'working',
    receivedAt: Date.now(),
    sessionId: 'sess-oc-2'
  })
  const afterWorking = worker.host.callsOf('statusBar.update') as { text: string; tone: string }[]
  const latestWorking = afterWorking[afterWorking.length - 1]
  assert.match(latestWorking.text, /^● /)
  assert.equal(latestWorking.tone, 'accent')

  // 点击状态栏执行 cycle-mode 命令，切换到 latest 模式
  const cmdOut = await worker.command('token-rate-monitor.cycle-mode')
  assert.equal(typeof cmdOut, 'string')
  assert.equal(host.data().settings.displayMode, 'latest')

  // 面板请求快照
  const snap = await worker.request('rates.snapshot')
  assert.equal(snap.conversations.length, 2)
  assert.equal(snap.currentConversationId, 'sess-oc-2')
  assert.equal(snap.displayMode, 'latest')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
