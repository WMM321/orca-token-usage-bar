# Orca Token Usage Bar

ZCode「token 用量状态条」的 Orca 移植版，**同步上游 v1.5.31**。目标：在 Orca 内尽量复刻原版的使用方式与 UI 交互。

## v0.3 新增（对应上游 1.5.30–1.5.31）

| 上游功能 | Orca 实现 | 说明 |
|---|---|---|
| 中英双语界面（1.5.30 / issue #607） | 状态栏文本、三项 tooltip、`Show Report` 报告、面板全部静态与动态文案随 Orca UI 语言切换 | 面板读 `orca.locale`（`en*` 判为英文），启动时经 `setLang` 请求把语言传给 worker；数字格式不随语言变化 |
| 宠物素材库（1.5.30–1.5.31） | **未移植** | 依赖 ZCode 桌面悬浮窗、`~/.zcode/zusage-pets/` 与图集运行时，Orca 插件 API 无对应物 |
| Fastfetch 温度传感器（1.5.31） | **未移植** | ZCode 资源中心的跨平台温度采集组件；Orca 资源视图只做 CPU/内存/进程树，未接 Fastfetch |
| 账号管家 / 远控身份桥 / 拉取模型（1.5.30–1.5.31） | **未移植** | 依赖 ZCode 私有账号、凭据解密与宿主模型设置，Orca 无对应物 |

## v0.2 新增（对应上游 1.5.26–1.5.29）

| 上游功能 | Orca 实现 | 说明 |
|---|---|---|
| 上下文容量 + 上下文组成（1.5.26） | 面板「上下文」视图：容量圆环、百分比、分类条形与图例 | 直读 Orca 只读会话库的真实 `contextUsage`（含 8 类分项与自动压缩阈值），不是估算 |
| 上下文明细 / 逐轮消息（1.5.26） | 同视图下方「逐轮上下文」+ 搜索过滤 | 只展示可见正文；**思考/reasoning 只计字符数、绝不显示原文** |
| 上下文洞察（1.5.26） | 面板「洞察」视图：回合/异常/上下文 KPI、按日柱状、会话 Top 列表 | 近 7 天，来自 Orca 回合生命周期 |
| 资源与性能中心（1.5.27） | 面板「资源」视图：系统 CPU/内存、Orca 进程树内存、15 分钟趋势曲线、进程列表 | 原生 Node 采样，未加载 ZCode 任何代码 |
| 用量查询失败徽标（1.5.28） | 状态栏 dot 变黄 + 页脚提示「显示的是上次数据」 | 失败不清零、不伪装成 0 |
| 额度消耗明细 / 独立浮窗 / 额度源分级（1.5.28） | **未移植** | 依赖 ZCode 私有凭据解密与账号体系，Orca 无对应物；建议用 Orca 自带用量段 |

## 当前形态

| 原版（ZCode） | Orca 版 |
|---|---|
| 悬浮状态条（composer 下方） | **Orca 原生状态栏 3 项**（`⚡ t/s`、`Σ tokens/$`、`ctx %`）+ 右侧栏面板 |
| ⚙ 齿轮设置面板 | 面板内齿轮（主题/紧凑数字/显示模型/官方口径）+ 四视图标签页 |
| 中英双语界面（跟随 ZCode 语言） | 面板读 `orca.locale`，状态栏/报告/面板文案随 Orca UI 语言切换 |
| `/usage`、`/context` | 命令面板：`Token Usage: Refresh` / `Show Report` |

**平台硬限制**（不是实现问题）：Orca 插件 API 不支持输入框上方悬浮层、消息流内插行、浮动窗口；面板只能停靠右侧栏。

## 架构

```
orca-plugin.json            trusted-worker 清单：statusBarItems + commands + panel + capabilities
src/worker.mjs              Orca worker：会话解析、轮询转录、状态栏更新、panel RPC、命令
src/usage/jsonl.mjs         数据内核：增量 tail、message.id 去重、cost-state 差分、子代理聚合
src/usage/today.mjs         今日成本（跨零点基线）
src/usage/context.mjs       Orca 只读会话库：上下文组成、回合状态、上下文洞察
src/usage/sysmon.cjs        原生资源采样（CPU/内存/Orca 进程树/趋势）
src/usage/i18n.mjs          中英双语文案与本地时间格式（跟随 orca.locale）
panel/index.html            右侧栏面板：总览/上下文/洞察/资源 四视图
scripts/probe.mjs           本地只读探针：直接对真实转录算一遍统计
scripts/mock-run.mjs        本地 mock Orca API 跑 worker 全链路（无需加载插件）
```

数据流：

```
Orca host API (workspace.readContext / agents.list)
        ↓ 当前 Claude sessionId
Claude transcript ~/.claude/projects/<cwd>/<sessionId>.jsonl
Orca DB agent-session-domain.db（只读，mode=ro）
        ↓ 增量 tail + 回合/上下文查询
usage core（去重 / cost-state 差分 / subagents / 上下文分类）
        ↓
statusBar.update ×3  +  panels.handle('snapshot'|'context'|'insights'|'resources'|'setLang') → 面板
```

## 数据口径

- **每轮**：从最近一条真实用户 prompt 起，统计其后的 API 调用；`output_tokens` 按 `message.id` 去重（同一响应会按 content block 重复 2–5 行）。
- **tok/s**：`输出 tokens ÷ 各次 API 请求耗时之和`（API 时间口径）；墙钟口径 = 输出 ÷ 整轮墙钟（含工具等待）。
- **会话成本/总量**：取最近一条 `cost-state` 的 `modelUsage` 累计值；每轮成本用相邻 `cost-state` 差分。
- **上下文**：最近一次请求的 `input + cache_read + cache_creation + output`，是上下文规模，不是计费 token。
- **今日**：会话数与官方 tokens 来自 `agent.listSessions`（会话累计口径）；今日成本 = 每个今日会话最近 `cost-state` 总额减去本地零点前最后一个快照（跨午夜会话的近似增量）。
- **工作区/分支**：来自 `host.call('workspace.readContext')`。
- **子代理**：`<session>/subagents/*.jsonl` 单独聚合（Orca 的 contextUsage 不含子代理）。
- **TTFT 不可得**：转录没有首 token 事件；只有「首内容块落盘延迟」，不冒充 TTFT。
- **额度**：Orca 主进程内存中的 rate-limit 数据不在公共 API 内；本插件不自绘额度，建议使用 Orca 自带用量段。

## 权限（manifest capabilities）

- `workspace:read`：当前工作区/焦点
- `agent:read`：agent 状态与 sessionId
- `history:read`：Orca 官方会话列表（`agent.listSessions.totalTokens`，用于交叉校验）
- `storage:own`：面板设置持久化

`execution: trusted-worker`：worker 在独立 Node 进程、以当前用户权限运行（无沙箱）。

## 开发/加载

```bash
orca plugin validate .
orca plugin dev load .            # 首次会打印 approval fingerprint
orca plugin dev load . --approve <fingerprint>
orca plugin dev watch . --check   # 改文件自动重载
orca plugin dev unload .          # 卸载开发插件
```

本地离线验证（不加载进 Orca）：

```bash
node scripts/probe.mjs <claude-session-id>
node scripts/mock-run.mjs
```

## 已知限制

- Orca 状态栏项是纯文本（≤64 字符）+ 内置图标 + tooltip + 点击命令；没有富 UI、没有悬浮、不能从状态栏打开面板。
- 插件面板只能在右侧栏（不能浮动/置顶/脱离窗口）；打开需用户点 activity bar。
- 聊天消息流没有装饰/附加行 API，原版「每轮速率行」无法 1:1 复刻。
- 若确实需要「输入框上方悬浮条」，只能改 Orca renderer（asar 补丁，升级即失效，风险高）或另做外部置顶窗口——都不在官方插件能力内。

## Roadmap

1. 右侧栏面板视觉再贴近原版（三形态、更多原版单元格、折叠/排序）。
2. 日/项目维度基线（`storage:own` 持久化 + 跨天重置）。
3. `/usage` 等价命令与 skill/MCP（复用原版 `usage_mcp.py` 的接口形态，数据源换成 Orca 会话）。
4. 官方口径校验与异常提示（转录缺失、模型未知成本）。
5. 可选实验：外部置顶悬浮窗（独立进程，读同一数据源）。
