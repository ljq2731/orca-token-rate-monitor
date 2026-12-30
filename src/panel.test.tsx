import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'

import type { RatesSnapshot } from './protocol.ts'
import * as panel from './panel.tsx'

let view: TestPanel | undefined
afterEach(async () => {
  if (view) {
    await view.unmount()
    view = undefined
  }
})

function makeSnapshot(overrides?: Partial<RatesSnapshot>): RatesSnapshot {
  const now = 1_760_000_000_000
  return {
    updatedAt: now,
    focusedWorkspaceId: 'ws-a',
    focusedWorkspaceName: 'demo-plugin',
    currentConversationId: 'sess-1',
    activeCount: 1,
    statusBarText: '● 86.4 tok/s · 均 72.1 · 3.2k',
    statusBarTooltip: '[Antigravity] Implement status bar token rate',
    statusBarTone: 'accent',
    displayMode: 'current',
    includeReasoning: true,
    showTotalTokens: true,
    conversations: [
      {
        id: 'sess-1',
        nativeId: 'nat-1',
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
        updatedAt: now - 5_000,
        source: 'antigravity',
        recentTurns: [
          {
            at: now - 5_000,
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
        id: 'sess-2',
        nativeId: 'nat-2',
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
        updatedAt: now - 30_000,
        source: 'opencode',
        recentTurns: []
      }
    ],
    ...overrides
  }
}

test('renders conversation rates table, details, filtering, and handles live posts', async () => {
  let snap = makeSnapshot()
  const host = mockHost({
    requests: {
      'rates.snapshot': () => snap,
      'rates.refresh': () => snap,
      'rates.setDisplayMode': ({ mode }) => {
        snap = { ...snap, displayMode: mode, statusBarText: '● 86.4 t/s' }
        return snap
      },
      'rates.setIncludeReasoning': ({ includeReasoning }) => {
        snap = { ...snap, includeReasoning }
        return snap
      }
    }
  })

  view = await mount(panel, { host })

  assert.ok(view.find({ text: /86\.4 tok\/s/ }))
  assert.deepEqual(view.rowsOf({ label: '各对话 Token 速率列表' }), ['sess-1', 'sess-2'])

  await view.select({ label: '列表范围' }, 'workspace')
  assert.deepEqual(view.rowsOf({ label: '各对话 Token 速率列表' }), ['sess-1'])

  await view.select({ label: '列表范围' }, 'all')
  await view.selectRows({ label: '各对话 Token 速率列表' }, ['sess-2'])
  assert.ok(view.find({ text: /kimi-k3\.2-flash/ }))

  await view.post('rates.updated', makeSnapshot({ statusBarText: '● 99.5 tok/s · 均 81.0' }))
  assert.ok(view.find({ text: /99\.5 tok\/s/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('renders empty state when no conversations have token rates yet', async () => {
  const emptySnap = makeSnapshot({
    currentConversationId: null,
    activeCount: 0,
    statusBarText: '— tok/s',
    statusBarTone: 'neutral',
    conversations: []
  })
  const host = mockHost({
    requests: {
      'rates.snapshot': () => emptySnap,
      'rates.refresh': () => emptySnap
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: /暂无对话速率记录/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})
