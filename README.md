# Token Rate Monitor — Orca Plugin

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

一个零外部依赖的 [Orca](https://www.onorca.dev/) 插件：在**底部状态栏右侧**实时展示每个对话的 Token 生成速率（`tok/s`），并提供配套侧边栏面板查看所有对话的速率排行榜与每轮明细。

> Display per-conversation token generation speed (`tok/s`) in Orca's bottom status bar, with a companion sidebar panel showing all conversations and per-turn rate history. Zero external dependencies — runs directly on Orca's built-in runtime (no system Node.js required).

---

## 功能特性 / Features

- **底部状态栏实时速率**：自动跟踪当前聚焦工作区/对话，展示最新一轮速率、会话平均速率与累计输出 Token；生成中自动高亮（`accent`）并显示 `●` 指示。
- **悬停详情 Tooltip**：悬停状态栏即可查看对话标题、模型、最新/均值/峰值速率、输出/推理/输入 Token、平均 TTFT（首 Token 延迟）以及近期其他对话速率对比。
- **点击循环切换显示模式**：点击底部状态栏项可在 5 种模式间切换：
  1. **当前对话（最新 + 均值）**：`● 86.4 tok/s · 均 72.1 · 3.2k`
  2. **仅最新一轮速率**：`● 86.4 tok/s · 3.2k`
  3. **仅对话平均速率**：`均 72.1 tok/s · 3.2k`
  4. **精简模式**：`86.4 t/s`
  5. **当前对话 + 活跃会话数**：`● 86.4 tok/s · 2活跃`
- **全对话速率明细面板**：在右侧「Token 速率」面板中按最新速率、平均速率、输出量、更新时间排序，支持筛选「仅当前工作区 / 全部对话」，点击任意对话即可查看最近各轮次速率走势。
- **多 Agent 支持**：
  - **Antigravity**：只读解析本地 `agy-sessions` 对话 `transcript.jsonl`（自动处理多并行工具调用的流式耗时）
  - **OpenCode**：只读查询本地 `opencode.db`（使用 `streamed - firstToken` 精准计算纯解码速率与 TTFT，可选是否计入 `reasoning` Token）
  - **Claude Code / Codex**：只读解析 `~/.claude/projects/**/*.jsonl` 与 `~/.codex/sessions/**/*.jsonl`
  - **通用回退**：结合 Orca `agent.listSessions` 实时增量估算其他 Agent 的速率
- **开箱即用 / 隐私安全**：
  - 零第三方 npm 依赖，直接运行在 Orca 内置运行时上（兼容内置 Electron Node `node:sqlite` 与 Bun `bun:sqlite`，宿主机无需单独安装 Node.js）。
  - 100% 本地只读，无任何网络请求，不修改任何数据库或会话文件。

---

## 安装 / Installation

要求 Orca `>= 1.4.300`。

### 从 GitHub 安装

```bash
orca plugin install ljq2731/orca-token-rate-monitor
```

> 首次安装带后台 Worker 的插件时，Orca 会展示所需权限清单和审批指纹（`--approve <fingerprint>`），确认后带指纹重新执行即可启用。

### 从本地目录安装

```bash
git clone https://github.com/ljq2731/orca-token-rate-monitor.git
orca plugin install ./orca-token-rate-monitor
```

---

## 设置项 / Settings

可在 Orca 的 **Settings → Plugins → Token Rate Monitor** 中自定义：

| 设置项 | 说明 | 默认值 |
| --- | --- | --- |
| `displayMode` | 状态栏显示模式（`current` / `latest` / `average` / `compact` / `fleet`） | `current` |
| `pollIntervalSec` | 后台刷新间隔（1–30 秒） | `2` |
| `includeReasoning` | 对区分 `reasoning` 与 `output` 的会话（如 OpenCode）将推理 Token 计入输出速率 | `true` |
| `showTotalTokens` | 状态栏是否附带累计输出 Token 总量 | `true` |

---

## 权限说明 / Capabilities

| 权限 | 用途 |
| --- | --- |
| `workspace:read` | 获取当前聚焦工作区与工作区列表，在切换对话时同步状态栏 |
| `agent:read` | 监听 `agent.status.changed` 事件，及时识别正在生成的对话 |
| `history:read` | 调用 `agent.listSessions` 作为通用会话列表与速率回退数据源 |
| `settings:own` | 读写本插件自身配置 |
| `storage:own` | 本插件私有存储 |

---

## 本地开发与测试 / Development

```bash
# 生成/刷新 Orca 插件 TypeScript 类型
orca plugin types .

# 校验清单与 Host API 调用
orca plugin validate . --json

# 运行单元测试
orca plugin test . --json

# 渲染检查全部面板状态
orca plugin check . --json

# 热重载开发调试
orca plugin dev watch .
```

---

## 开源协议 / License

本项目采用 [MIT License](LICENSE) 开源。
