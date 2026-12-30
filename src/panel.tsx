import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  EmptyState,
  Grid,
  Heading,
  IconButton,
  KeyValue,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Skeleton,
  Stack,
  Switch,
  Table,
  Text,
  type PanelContext,
  type TableColumn,
  type TableRow,
  type TableSort,
  type Tone
} from 'orca'

import {
  agentDisplayName,
  DISPLAY_MODE_LABELS,
  DISPLAY_MODES,
  formatRate,
  formatTokens,
  formatTtft,
  sourceLabel,
  truncateText
} from './metrics.ts'
import type { ConversationRate, DisplayMode, RatesSnapshot } from './protocol.ts'

const snapshotAtom = atom<RatesSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const errorAtom = atom<string | null>(null)
const scopeAtom = atom<'all' | 'workspace'>('scope', 'all')
const sortAtom = atom<TableSort>('sort', { column: 'updatedAt', direction: 'desc' })
const selectedIdAtom = atom<string | null>(null)

const MODE_OPTIONS = DISPLAY_MODES.map((m) => ({
  value: m,
  label: DISPLAY_MODE_LABELS[m]
}))

const SCOPE_OPTIONS = [
  { value: 'all', label: '全部对话' },
  { value: 'workspace', label: '仅当前工作区' }
] as const

const TABLE_COLUMNS: readonly TableColumn[] = [
  { key: 'title', label: '对话', width: 'auto', minWidth: 'md', sortable: true },
  { key: 'agent', label: 'Agent', width: 'sm', hideBelow: 'sm', sortable: true },
  { key: 'latest', label: '最新速率', align: 'end', width: 'sm', sortable: true },
  { key: 'avg', label: '平均速率', align: 'end', width: 'sm', hideBelow: 'sm', sortable: true },
  { key: 'output', label: '输出 Token', align: 'end', width: 'sm', hideBelow: 'md', sortable: true },
  { key: 'updatedAt', label: '更新', align: 'end', width: 'sm', sortable: true }
]

function statusTone(status: ConversationRate['status']): Tone {
  switch (status) {
    case 'working':
      return 'accent'
    case 'blocked':
    case 'waiting':
      return 'warning'
    case 'done':
      return 'success'
    default:
      return 'neutral'
  }
}

function statusLabel(status: ConversationRate['status']): string {
  switch (status) {
    case 'working':
      return '生成中'
    case 'waiting':
      return '等待输入'
    case 'blocked':
      return '需确认'
    case 'done':
      return '已完成'
    default:
      return '空闲'
  }
}

async function loadSnapshot(force: boolean): Promise<void> {
  set(errorAtom, null)
  try {
    const snap = await plugin.request(force ? 'rates.refresh' : 'rates.snapshot')
    set(snapshotAtom, snap)
    if (!read(selectedIdAtom) && snap.currentConversationId) {
      set(selectedIdAtom, snap.currentConversationId)
    }
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : '读取速率数据失败')
  } finally {
    set(loadingAtom, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('rates.updated', (snap) => {
      set(snapshotAtom, snap)
      set(loadingAtom, false)
      set(errorAtom, null)
      if (!read(selectedIdAtom) && snap.currentConversationId) {
        set(selectedIdAtom, snap.currentConversationId)
      }
    })
  )
  void loadSnapshot(false)
}

function sortConversations(
  list: readonly ConversationRate[],
  sort: TableSort
): ConversationRate[] {
  const dir = sort.direction === 'asc' ? 1 : -1
  return [...list].sort((a, b) => {
    switch (sort.column) {
      case 'title':
        return a.title.localeCompare(b.title) * dir
      case 'agent':
        return a.agent.localeCompare(b.agent) * dir
      case 'latest':
        return ((a.latestTokPerSec ?? -1) - (b.latestTokPerSec ?? -1)) * dir
      case 'avg':
        return ((a.avgTokPerSec ?? -1) - (b.avgTokPerSec ?? -1)) * dir
      case 'output':
        return (a.outputTokens - b.outputTokens) * dir
      case 'updatedAt':
      default:
        return (a.updatedAt - b.updatedAt) * dir
    }
  })
}

export default function TokenRatePanel() {
  const snapshot = read(snapshotAtom)
  const loading = read(loadingAtom)
  const error = read(errorAtom)
  const scope = read(scopeAtom)
  const sort = read(sortAtom)
  const selectedId = read(selectedIdAtom)

  if (loading && !snapshot) {
    return (
      <Stack gap="md">
        <Heading level={2}>Token 速率</Heading>
        <Skeleton shape="block" label="加载对话速率数据" />
        <Skeleton shape="text" lines={4} label="加载列表" />
      </Stack>
    )
  }

  const conversations = snapshot?.conversations ?? []
  const focusedWsId = snapshot?.focusedWorkspaceId ?? null
  const filtered =
    scope === 'workspace' && focusedWsId
      ? conversations.filter((c) => c.workspaceId === focusedWsId)
      : conversations
  const sorted = sortConversations(filtered, sort)

  const current =
    conversations.find((c) => c.id === snapshot?.currentConversationId) ?? conversations[0] ?? null
  const inspected =
    conversations.find((c) => c.id === selectedId) ?? current ?? null

  const rows: TableRow[] = sorted.map((c) => {
    const isCurrent = c.id === snapshot?.currentConversationId
    const titlePrefix = c.status === 'working' ? '● ' : isCurrent ? '★ ' : ''
    return {
      key: c.id,
      cells: {
        title: `${titlePrefix}${truncateText(c.title, 32)}`,
        agent: agentDisplayName(c.agent),
        latest: formatRate(c.latestTokPerSec, true),
        avg: formatRate(c.avgTokPerSec, true),
        output: formatTokens(c.outputTokens),
        updatedAt: c.updatedAt > 0 ? { type: 'relative', at: c.updatedAt, format: 'short' } : '—'
      }
    }
  })

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="sm">
        <Row align="center" gap="sm">
          <Heading level={2}>Token 速率</Heading>
          {snapshot && snapshot.activeCount > 0 ? (
            <Badge tone="accent">{snapshot.activeCount} 活跃</Badge>
          ) : null}
        </Row>
        <IconButton
          icon="refresh"
          label="刷新速率"
          variant="ghost"
          size="sm"
          onPress={() => void loadSnapshot(true)}
        />
      </Row>

      {error ? (
        <Callout tone="danger" title="刷新失败" icon="error">
          <Text size="sm">{error}</Text>
        </Callout>
      ) : null}

      {snapshot ? (
        <Card
          title="底部状态栏预览"
          description={
            snapshot.focusedWorkspaceName
              ? `当前工作区：${snapshot.focusedWorkspaceName}`
              : '全局最近活跃对话'
          }
        >
          <Stack gap="sm">
            <Row justify="between" align="center" gap="sm" wrap>
              <Badge tone={snapshot.statusBarTone}>{snapshot.statusBarText}</Badge>
              {current ? (
                <Text size="xs" muted truncate>
                  {agentDisplayName(current.agent)} · {truncateText(current.title, 24)}
                </Text>
              ) : null}
            </Row>
            <Grid columns={2} gap="sm">
              <Select
                label="状态栏模式"
                value={snapshot.displayMode}
                options={MODE_OPTIONS}
                onChange={(val) => {
                  void plugin.request('rates.setDisplayMode', { mode: val as DisplayMode })
                }}
              />
              <Select
                label="列表范围"
                value={scope}
                options={SCOPE_OPTIONS}
                onChange={(val) => set(scopeAtom, val === 'workspace' ? 'workspace' : 'all')}
              />
            </Grid>
            <Switch
              label="OpenCode 等计入推理 (reasoning) Token"
              checked={snapshot.includeReasoning}
              onChange={(checked) => {
                void plugin.request('rates.setIncludeReasoning', { includeReasoning: checked })
              }}
            />
          </Stack>
        </Card>
      ) : null}

      {sorted.length === 0 ? (
        <EmptyState
          title="暂无对话速率记录"
          description={
            scope === 'workspace'
              ? '当前工作区还没有带 Token 统计的对话，切换到“全部对话”可查看其他工作区。'
              : '发送任意对话后，此处和底部状态栏将自动显示 Token 生成速率。'
          }
          icon="gauge"
        >
          <Row gap="sm">
            {scope === 'workspace' ? (
              <Button size="sm" variant="outline" onPress={() => set(scopeAtom, 'all')}>
                查看全部对话
              </Button>
            ) : null}
            <Button size="sm" onPress={() => void loadSnapshot(true)}>
              立即刷新
            </Button>
          </Row>
        </EmptyState>
      ) : (
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Text size="xs" muted>
              共 {sorted.length} 个对话（点击行查看每轮详情）
            </Text>
            {snapshot ? (
              <Text size="xs" muted>
                更新于 <RelativeTime at={snapshot.updatedAt} format="short" />
              </Text>
            ) : null}
          </Row>

          <Table
            label="各对话 Token 速率列表"
            columns={TABLE_COLUMNS}
            rows={rows}
            sort={sort}
            selectionMode="single"
            selected={inspected ? [inspected.id] : []}
            maxHeight="md"
            emptyText="无匹配对话"
            onSortChange={(next) => set(sortAtom, next)}
            onSelectionChange={({ keys }) => {
              if (keys[0]) set(selectedIdAtom, keys[0])
            }}
          />
        </Stack>
      )}

      {inspected ? (
        <Card
          title={truncateText(inspected.title, 36)}
          description={`${agentDisplayName(inspected.agent)}${inspected.model ? ` · ${inspected.model}` : ''}`}
        >
          <Stack gap="sm">
            <Row gap="sm" align="center" wrap>
              <Badge tone={statusTone(inspected.status)}>{statusLabel(inspected.status)}</Badge>
              <Badge tone="neutral">{sourceLabel(inspected.source)}</Badge>
              {inspected.workspaceName ? (
                <Text size="xs" muted truncate>
                  工作区：{inspected.workspaceName}
                </Text>
              ) : null}
            </Row>

            <KeyValue
              label="选中对话速率详情"
              items={[
                { label: '最新一轮速率', value: formatRate(inspected.latestTokPerSec), tone: 'accent' },
                { label: '会话平均速率', value: formatRate(inspected.avgTokPerSec) },
                { label: '峰值速率', value: formatRate(inspected.peakTokPerSec), tone: 'success' },
                { label: '平均 TTFT', value: formatTtft(inspected.avgTtftMs) },
                {
                  label: '当前上下文',
                  value: inspected.contextTokens > 0 ? formatTokens(inspected.contextTokens) : '—'
                },
                { label: '累计输出 Token', value: formatTokens(inspected.outputTokens) },
                {
                  label: '推理 Token',
                  value: inspected.reasoningTokens > 0 ? formatTokens(inspected.reasoningTokens) : '—'
                },
                {
                  label: '累计输入（未缓存 / 缓存）',
                  value: `${formatTokens(inspected.inputTokens)} / ${formatTokens(inspected.cacheReadTokens)}`
                },
                { label: '有效统计轮次', value: `${inspected.turns} 轮` }
              ]}
            />

            {inspected.recentTurns.length > 0 ? (
              <Stack gap="xs">
                <Separator />
                <Text size="xs" weight="semibold" muted>
                  最近 {inspected.recentTurns.length} 轮生成速率
                </Text>
                <Box direction="column" gap="xs">
                  {[...inspected.recentTurns].reverse().map((turn, idx) => (
                    <Row key={`${turn.at}-${idx}`} justify="between" align="center" gap="sm">
                      <Text size="xs" muted>
                        <RelativeTime at={turn.at} format="short" />
                      </Text>
                      <Row gap="sm" align="center">
                        <Text size="xs" muted>
                          {formatTokens(turn.outputTokens)} tok / {(turn.durationMs / 1000).toFixed(1)}s
                        </Text>
                        <Badge tone={turn.tokPerSec >= 80 ? 'success' : 'neutral'}>
                          {formatRate(turn.tokPerSec, true)}
                        </Badge>
                      </Row>
                    </Row>
                  ))}
                </Box>
              </Stack>
            ) : null}
          </Stack>
        </Card>
      ) : null}
    </Stack>
  )
}
