# dsh-llm-antigravity-acp

把本机已登录的 Google Antigravity CLI（`agy`）作为 DeepSeek Harness 的一级模型 provider 接入。模型出现在输入框右下角的模型选择器里，与 DeepSeek、GLM 等直连 provider 同级使用。DSH 和 CLI 分别管理自己的上下文压缩。

**0.4.14**：允许插件在 DSH `0.4.0-rc.1` 起的 0.4 系列加载，保留原有 0.2 / 0.3 兼容范围。

**0.4.13**：
- **新增多账号 7 天周配额预热（参考 `lbjlaq/Antigravity-Manager`）**：
  - **直连 Cloud Code PA 极轻量 HTTP 预热**：针对 100% 满额且 7 天重置倒计时未启动（空 `resetTime`、已到重置点 ±60s 或 7 天满时间滑动窗口）的周配额组（`Gemini`、Pro 独立 `Argon`、`Claude / GPT`），复用各账号独立代理隔离与 OAuth 凭据向 `v1internal:streamGenerateContent?alt=sse`（失败回退 `generateContent`）发送极小额请求（`ping` / `Say hi`、`maxOutputTokens: 1`），不拉起 `agy acp` 子进程、不污染会话，单次仅消耗约 0.0006% 周配额即可锁死并启动 7 天倒计时。
  - **自动后台调度 + 持久化防重复冷却**：新增即时生效配置 `weeklyWarmup`（默认关闭，开启后每 5 分钟及配额刷新后自动检测）与 `weeklyWarmupGroups`（默认覆盖 `gemini` / `argon` / `claude`，支持设置页按组勾选）；`<pluginHome>/warmup-history.json` 原子持久化历史记录，自动周预热成功冷却 **6 天**、失败冷却 **1 小时**，遇 403 验证要求立即暂停并上报；自动挑选账号真实活跃的最低档代表模型（如 `gemini-3.8-flash-low`、`claude-sonnet-5-5-low`），跳过未开通/已禁用模型。
  - **手动预热与状态提示**：新增 `quotaWarmup` 远程接口；设置页账号区新增「一键预热」（带内联确认与 4 小时冷却防误触，上限 3 并发），单账号卡片与额度抽屉新增「预热」按钮（单账号跳过 4 小时冷却）与「待预热」徽标，预热完成后自动刷新配额并展示新启动的 7 天倒计时。

**0.4.12**：
- **适配 `agy 1.6.x` 内置 `schedule` 后台交接**：识别保持 `in_progress` 的 `schedule` 后台移交帧（支持数组 `content` 与深层 `rawOutput` 嵌套），立即以 `background` 结算 `agy_native · schedule` 镜像卡、排空 `inFlightNativeTools` 并启用 `wait_background` 安静落盘，支持等待期间持续插话不取消定时器；真实终态到达时自动唤醒 `wait_background`、跨回合准确补记 `completedMirrors`，并保持取消抑制期间与旧版 `completed` 交接路径下的后台活跃状态一致。
- **冷重放预算对齐 `agy 1.6.3` 单次输入上限（160KB → 140KB）并完善超长消息截断**：避免长会话冷重建时尾部最新用户输入被静默截断；单条超预算的非工具历史消息保留预算内前缀，对含超大 `tool-call` 参数的 `assistant` 消息保留调用头并截断参数，且混淆模式下的 `system` 截断标记保持完整。
- **提前无破坏兼容 DSH 0.4.x 关联服务键**：前端设置客户端优先解析 `remote:antigravityAcp`，缺失目标方法时平滑回退至 `remote.antigravityAcp`，同时保持对 DSH 0.2.x / 0.3.x 兼容（`engines.dsh` 区间待实机验证 DSH 0.4.x 后统一放宽）。

**0.4.11**：
- **适配 Antigravity 2.40+ Unified（`884` + `flexible-api`）与双通道 OAuth**：现代 `agy`（`>= 1.5.28`）登录默认改走 `agy login --no-browser`（Unified 通道），支持在登录面板中一键切换 `Unified (2.40+)` / `旧版个人` 通道，并自动识别双通道凭据（保留原有旧版凭据与新版并存）；Cloud Code 请求为 Unified 消费级账号自动补传 `X-Aicode-Account-Track: consumer` 并在轨道不匹配（`GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT` / `SUBSCRIPTION_REQUIRED` / `PERMISSION_DENIED`）时单次自动切换重试，同时更新默认 Hub User-Agent 至 `2.42.0`；全链路识别 `unauthorized_client` / `invalid_client` 续期拒绝并触发切号与「需要重新登录」引导；修复已有账号点击重新登录/一键「升级 2.40+」时轮询误判旧邮箱导致登录面板瞬间自动关闭的问题。
- **适配 `agy acp` 内置 `ask_question`（ACP `elicitation/create` 表单协议）**：与 DSH 原生用户提问卡片及回复气泡双向联动，握手声明 `elicitation.form`，将模型发起的内置提问桥接为原生 `ask_user_question` 步骤，自动规整 `(Recommended)` / `（推荐）` 前缀为 DSH 徽章后缀，支持单选、多选、自定义输入、单项跳过、整批取消、`timed` 模式 `timeout: -1`、大文本不截断及子代理安全降级，并避免在 `mirrorNativeSteps` 下重复镜像为 `agy_native`。

**0.4.10**：修复 `agy` 把 `⚠ INVALID_ARGUMENT (code 400)` 当作正常回答显示的问题。仅在成功加载新工具组、尚无正文且没有操作重放风险时，遇到通用 400 会在新 ACP 会话中沿用工具结果，最多恢复一次。明确的参数错误不会自动重试或切换账号。

**0.4.9**：修复 `agy` 将模型额度耗尽和登录过期提示作为普通回复发出时不切号的问题。换号时保留已有的 DSH 工具结果；原生命令缺少确认记录时暂停，避免自动重复操作。

**0.4.8**：新增 Google 企业版与团队版套餐识别及专属徽标标注（覆盖 `Gemini Teams Standard` / `Gemini Teams Premium`、`Workspace Pay-As-You-Go`、`Google AI Ultra for Business`、`Gemini Enterprise Standard / Plus / Ultra / PAYG / EDU` 及 Google Workspace 各版本），自动修正旧缓存将 `Gemini Teams Premium` 误标为 `PRO` 的问题；适配企业/团队套餐无个人 5h/周进度条的配额展示与 `-paygo-disabled` 模型权限解析。

**0.4.7**：修复 [Windows 本机额度误报未登录](https://github.com/lili-luo/dsh-plugin-bundle/issues/26) 和 [Android/Termux 新建会话失败](https://github.com/lili-luo/dsh-plugin-bundle/issues/27)，兼容 `agy` 统一登录。Windows 用户无需导出凭据；Android 请使用 `agy` 1.5.26 或更高版本。

## 使用前请先看

**宿主依赖 / Host requirements**：`llm`、`subprocess`。0.4.4 起只在宿主入口的 `inject` 命名导出声明这两个必需服务；补丁负责挂载原有入口。需要本地 `agy` 和账号，可能读取该账号凭据查询额度，并启动 CLI。The provider launches the signed-in CLI and can read local credentials to load plan and quota information. Native mode delegates tool execution to the CLI; the optional bridge uses DSH tools and can rewrite prompt text.

从 0.4.3 起，发行包不再内置第三方 OAuth 客户端密钥。可选的 Cloud Code 查询遇到凭据过期时，插件只在已登录账号的环境中请求官方 CLI 刷新，并重新读取该账号凭据。若 CLI 不可用或未刷新，请在官方 CLI 重新登录。此变更不要求迁移 DSH 配置。

本仓库和 LINUX DO 上的介绍帖已经公开。在 DSH 执行（`bridge`）模式下默认开启「提示词混淆」（可在设置页关闭）；切换为 Antigravity 执行（`native`）模式时自动关闭混淆并隐藏该开关。封号也已经出现。

请谨慎使用。目前付费套餐暂时还没有封号；活动、赠送一类套餐封号比较集中。拿活动号接入之前，先确认这个号可以承受损失。

## 工作方式

```mermaid
flowchart LR
    DSH[DSH agent loop] -->|stream| A[AntigravityAdapter]
    A -->|ACP v1 stdio| F["agy acp"]
    F -->|桌面每会话独立 worker，Android 单进程| W[模型会话]
    W -->|HTTP MCP tools/call| B[127.0.0.1 MCP 桥]
    B -->|挂起，交给 DSH 执行| DSH
```

| 环节 | 做法 |
|---|---|
| 进程 | 由 `ctx.subprocess` 启动本机官方 `agy acp`，凭据留在官方进程与系统凭据库（macOS 钥匙串 / Windows 凭据管理器）；Windows 下显式传入 `USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`SystemRoot`、`PATH` 等用户目录与系统目录变量 |
| 客户端标识 | `native`（Antigravity 执行）下 ACP `clientInfo` 为 `{ name: "deepseek-harness", version: "<插件版本>" }`，不传 `--override_user_agent_name`，由 `agy` 使用自身默认 `User-Agent`；`bridge`（DSH 执行）下 `clientInfo` 使用 `antigravity` 与 `agy --version` 的 `major.minor.patch`（读不到时为 `1.5.5`），并传 `--override_user_agent_name antigravity` |
| 隔离 | 独立 `--gemini-dir`（默认 `$DSH_HOME/storages/antigravity-acp`，启动时自动从旧 `$DSH_HOME/cache/antigravity-acp` 迁出有效账号目录与索引），预置 `settings.json` 默认 `"Gemini 4 Hydrogen (High)"` 与 `"512K"`，并从本机 `~/.gemini/config/config.json`（`userSettings.useAiCredits`）与 `~/.gemini/antigravity-cli/settings.json` 同步 Google One AI Credits 开关；预置 `config/projects/default-cli-project.json`（消除每步的 `project_store_get_file_missing`）与 `agy/cache`、`antigravity-cli/cache` 下已完成的 `onboarding.json`。默认 `native`（Antigravity 执行）模式按官方原样启动，不传 `--agent`，不写 `dsh-bridge` 插件文件，并清理隔离目录下已有的 `config/plugins/dsh-bridge` 与 `agy/plugin_data/dsh-bridge`；仅在切换为 `bridge`（DSH 执行）模式时才写入 `dsh-bridge` agent（`tools: []` + `excludeDefaultComponents: true`）以去掉全部内置文件/终端工具。多账号时每个账号另有独立 `$HOME` 与独立凭据沙箱，见下节 |
| 工具执行方 | 配置项 `engineMode`，决定读写文件、跑命令由谁来做，见下文[工具执行方](#工具执行方) |
| 工具 | DSH 工具经每会话独立的 MCP 端点暴露为 `mcp_dsh_<name>`，超出 eager 阈值的工具完整描述同步写入 `<harness_tool_contracts>`；声明 `toolUpdate: in-history`，中途动态增删工具通过 `<harness_tool_update>` 与 `dsh_call_tool` 原地执行，让同一 ACP 会话的前缀保持稳定 |
| 长时工具 | agy 对单次 MCP 调用有 180 秒上限且 Gemini 隐式缓存存在空闲 TTL；默认超过 85 秒（`relayAfterMs`）的调用先返回“仍在运行”提示，模型调用 `dsh_await_result` 继续等待同一结果并刷新缓存活跃度，DSH 侧只看到一次工具调用 |
| 历史 | 同一 DSH 会话持续复用同一 ACP 会话，并在 `session-index.json` 持久化绑定，空闲回收或 DSH 重启后经原生 `session/load` 恢复原 SQLite 会话与 `thoughtSignature`；仅在上下文压缩或历史改写时以 `<dsh_history>` 转录重建（解锁时预算 2.2MB，未解锁时 140KB） |
| 系统提示 | 首次经 `_meta.antigravity.systemPrompt.append` 注入，同时将首轮 `AGENTS.md`（`agent-instructions`）提升至 `<user_rules>` 系统级槽位；声明 `systemPromptUpdate: in-history`，后续变化作为 `<system_update>` 增量发送。`bridge` 模式的隔离 agent 带 Antigravity `<identity>` 头。`bridge`（DSH 执行）模式下默认开启「提示词混淆」（`promptCloak: true`，可在设置页关闭），在送出前改写已知特征英文句（`@` 路径说明、Harness 身份句、RFC 2119 首行、Web GUI 段落的 `The browser provides no implicit DOM…` 句），并在系统提示词与工具描述的 5 字母以上英文散文词中插入零宽空格；`native`（Antigravity 执行）模式下强制不做混淆、原样发送，并在设置页隐藏该开关；工具名、`mcp_dsh_` 前缀、参数名、代码片段和路径始终保持原样 |

> 背景：早期 Antigravity ACP 服务按 `clientInfo.name` 白名单下发第三方模型（[antigravity-cli#1318](https://github.com/google-antigravity/antigravity-cli/issues/1318)）；实测 `agy` 1.5.5 对 `antigravity`、`jetbrains.dsh` 与任意名称均下发 Claude 与 GPT-OSS。插件在 `native` 模式下以 `deepseek-harness` 标识握手并保留 `agy` 默认 `User-Agent`，在 `bridge` 模式下使用 `antigravity` 标识，不修改官方二进制，也不接管登录态。模型与套餐矩阵见 [Choose a model](https://antigravity.google/docs/models/)。

## 工具执行方

这一项决定读文件、改文件、跑命令由谁来做。两种方式用的是同一个模型，区别只在执行工具的一方。

### Antigravity 执行（`engineMode: native`，默认）

agy 按官方原样启动，不加载自定义 agent：

```text
agy acp
  内置工具        保留            ← read_file / edit_file / write_file / run_command
  官方系统提示词  保留            ← DSH 只追加少量说明
  读写文件、命令  agy 自己执行    ← 工作目录绑定当前工作区
  权限            跟随 DSH 沙箱   ← read-only / workspace-write / danger-full-access
  DSH 补充工具    经 MCP 挂载     ← 子代理、技能、待办、Workflow 等不重叠的工具
```

与 agy 内置工具重叠的 DSH 工具（`read`、`write`、`edit`、`bash`、`glob`、`grep`、`working_directory`、`job_*`、`*_mcp_resource*`）在这一方式下不再挂载；子代理、Team、Workflow、Skill、`todo_write`、`ask_user_question`、`present`、Goal、Schedule、Web 与其他插件工具仍由 DSH 提供。

系统提示追加了简洁的工具执行指引：优先使用 `read_file` 读文件，多个只读命令并行拆成单条 `run_command`（避免 `;`/`&&`/`||` 串联或内联脚本），短耗时前台命令设置 `WaitMsBeforeAsync: 10000` 以减少 `manage_task` 轮询，网络或远程挂载目录优先使用单次精准检索或远端执行。

### DSH 执行（`engineMode: bridge`）

插件启动时生成一个自定义 agent `dsh-bridge`，并让 agy 加载它：

```text
agy acp --agent dsh-bridge
  内置工具        关闭            ← tools: []
  官方系统提示词  去掉            ← excludeDefaultComponents: true
  读写文件、命令  交回 DSH 执行   ← 经本地 MCP 端点转给 DSH
  审批与沙箱      DSH 负责        ← 与 DeepSeek 等模型完全一致
```

### 一次“改文件”请求怎么走

| 步骤 | DSH 执行 | Antigravity 执行 |
| :--- | :--- | :--- |
| 决定改哪里 | Antigravity | Antigravity |
| 实际写入文件 | DSH 的 `edit` 工具 | agy 的 `edit_file` 工具 |
| 审批弹窗 | DSH | DSH 沙箱策略 |
| 思考流里显示 | DSH 工具卡片 | `[agy]` 开头的步骤摘要 |

### 切换

设置页里可以即时切换。插件会重启 agy 进程，当前对话按 DSH 历史重建会话，从下一条消息起按新方式执行。

### 与 Google 条款的关系

[Antigravity 附加条款](https://antigravity.google/terms/)第 6 条允许通过 ACP 用第三方界面运行未修改的 agy，也允许用 MCP 扩展工具；禁止把 agy 改造成外部 Agent 循环的裸模型代理（raw model proxy）。“Antigravity 执行”属于前者，“DSH 执行”属于后者。

## 原生体验对照

| 能力 | 实现 |
|---|---|
| 上下文窗口 | 设置页显示全局窗口，模型菜单显示按模型与账号收窄后向 DSH 声明的值。CLI 的自动压缩和单条消息限制另算。 |
| 思考强度 | 按模型能力声明 `Low` / `Medium` / `High` / `XHigh` / `Max`（例如 `Gemini 4 Hydrogen` 与 `Gemini 4 Neon` 支持 `Low` / `Medium` / `High` / `XHigh`，`Claude 5.5` 支持 `Low` / `Medium` / `High` / `Max`），映射 ACP `thought_level`，同会话内切换不重建 |
| 思考流 | `agent_thought_chunk` → reasoning 块 |
| 用量与上下文表盘 | 经 `node:sqlite` 只读读取本机 `$home/agy/conversations/<sessionId>.db`，以每次生成的 `gen_metadata` 账单为用量来源，在每个 `tool-calls` 步与最终 `stop` 步逐步上报真实单步不相交 `TokenUsage`（`inputTokens` 为未命中缓存输入，缓存读/写与输出独立计入总量，首步无命中时显式携带 `cacheReadTokens: 0`），直接点亮 DSH 多步用量面板与底部圆环 `ContextMeter`。每步用量同时带 `decodeMs`（该步内各次模型调用的输出流式时长之和，不含首字延迟和 agy 执行工具的时间），DSH 底部 tok/s 据此计算，Antigravity 执行模式下也反映真实生成速度。每轮结束时插件从 `steps` 表补报本轮尾部没被 `gen_metadata` 覆盖的完成步，并记一条 `antigravity-acp: usage-gap` 日志；老版本 `agy` 没有 `gen_metadata` 表时直接读 `steps`（`step_type = 15` Protobuf `ModelUsageStats`）；无会话库环境自动回退至轮末归一化用量 |
| 子代理 | 每个 `(sessionId, purpose)` 一个 ACP 会话，父会话等待工具期间子代理并发运行；`spawn` / `fork` / `team` / `workflow`、标题生成、压缩摘要互不阻塞 |
| 长输出 | `max_tokens` 停止时在同会话自动续写（默认 3 次），对应设置项「超长续写」仅在设置页卡片内提供，输入框模型菜单只保留「上下文」 |
| 图片 | DSH 附件以 ACP 图片块发送；工具返回的图片以 MCP 图片内容回填 |
| 工具输出上限 | `agy` 对每个 MCP 工具结果有 10,240 字节上限，超出时切掉中段。插件先把每个结果收敛到 9,600 UTF-8 字节：`read` 保留头部和从开头起的完整行，闭合 `</content>`，并在末尾写明已显示的行号范围与下一页的 `offset`（建议 `limit: 160`）；其他工具保留按行对齐的头部（约七成预算）与尾部（约三成），中间写明省略的字节数与行数及缩小查询的办法。`read` 的工具说明与系统提示同时要求超过约 180 行的文件分页读取 |
| 取消与重试 | 取消发送 `session/cancel` 并释放挂起调用；错误映射到 `AUTH` / `QUOTA` / `RATE_LIMIT` / `TIMEOUT` / `TRANSPORT` / `SERVER`，由 `dsh-llm-retry` 退避重试。对话进行中切换工具执行方、提示词混淆或移除账号时，当前步骤以 `TRANSPORT` 立即结束并由 DSH 按新配置自动重试；`agy` 自身重试耗尽后输出的 `⚠ RESOURCE_EXHAUSTED (code 429)` 按 `RATE_LIMIT` 处理（换号或重试），不会当作回答显示 |
| 额度 | 输入框旁药丸默认优先显示当前模型组每周剩余比例；当 5 小时窗口归零（`≤ 0.5%`）或进入低余量瓶颈（`< 15%` 且低于每周）时，药丸自动切换为显示 5 小时瓶颈并变红预警。点击展开可查看每周主卡与 5 小时次行详情及重置倒计时。药丸每 30 秒同步缓存状态，按**当前选中模型**用调度器同一规则解析服务账号后只读该账号自己的窗口，展开面板标注数字所属账号与套餐；账号未开通该模型时显示「未开通」而不是任何百分比；切换模型时旧读会被清空并按模型丢弃迟到的应答 |
| 降级线路判定与自动重答 | Gemini 4 旗舰（Hydrogen / Neon / Carbon / Argon）的每次生成都会留下 `gen_metadata` 账单，插件据此检查五类信号：128K 截断、缓存断崖、解码过快（按 wall 速度与该模型的上限比较，上限见 `fastDecodeWallTps`；正文常在思考后一次性吐出，不看正文 stream 速度）、2048 块缓存、High 及以上档位零思考。128K 截断单独即判为降级；其余信号在正常线路上也会单独出现，同一步至少命中两类才判为降级。默认上限取官方 Antigravity App 本地 60 天会话中各模型 wall 速度的 p99 再上浮约 20%（Hydrogen 274→330、Neon 146→175、Carbon 106→130、Argon 97→120 tok/s）；按这套规则，官方 App 的 Hydrogen 步骤误判率从 9.1% 降到 0.07%。判定点有两个：回答结束时，以及工具调用执行前。指纹只是对线路的统计推断，并不能证明这次回答质量差，所以是否干预由 `degradeAction` 决定，可在设置页「降智处理」行即时切换，无需重启。默认 `truncation`：只有计费输入被截到 128K 上限（`context_truncated`）时才拒收并重答，因为这说明模型没有看到完整请求。其余判定只记录、在额度胶囊里显示，回答照常交付，工具调用照常交给 DSH，并继续受 DSH 原有权限和审批约束。`observe` 只记录，从不拒收。`legacy` 对任何降级判定都拒收。拒收后本步以 `DEGRADED_ROUTE` 失败，DSH 的模型请求重试层约 1 秒后重跑同一步，插件在原 ACP 会话里发出重答指令。以下两种情况会换新会话重发：首轮刚被拦下、会话还没完成过一轮时，原样重发原问题；同会话重答已失败一次时，换一个带 `[reanswer:…]` 标记的新会话，并全量回放对话历史。预算有两层：同一请求最多 4 次，同一用户轮次的所有工具步骤合计最多 4 次。预算用满后，文字回答和工具调用都照常交付，并标记可能降级，不再以错误中止任务。整个过程不让账号冷却、不换号 |
| 设置行 | 工具执行方、提示词混淆（仅 DSH 执行时显示）、上下文窗口、超长续写、降智处理、额度查询、额度切号在设置页使用统一行式控件：左侧标签、右侧当前值与 `›`，点开在同一张卡片内展开候选值（当前项打勾），选中即通过 `configure` 生效；其中「超长续写」仅在设置页卡片内提供，输入框模型菜单只保留「上下文」。显示别名在同一张卡片里编辑：分组名和各模型显示名只改菜单文案，路由 id 不变；保存失败时保留草稿 |

## 多账号

同一个插件可以挂多个 Antigravity 账号，额度用尽时自动换号继续。模型推理全程只调官方 `agy` 二进制。默认额度查询在 `agy` 1.5.22 起使用 `agy usage --json`，由 CLI 判断登录状态；旧版仍在确认登录后调用 `agy -p /usage`，避免触发交互式登录。Windows 本机账号在 `agy` 1.5.28 起使用 `agy login --status` 识别邮箱。插件不导出 Windows 凭据管理器中的密钥；只有系统凭据、没有可读 OAuth 文件时，Cloud Code 直连会回退到 CLI 额度，套餐徽标可能不可用。

Android/Termux、无桌面 Linux 和其他文件存储环境支持旧登录与统一登录。插件按 `AGY_UNIFIED_LOGIN` 和会话标记选择登录，保留统一登录的空标记文件，只在同一登录槽内比较刷新时间。无需把 `-unified` 文件改名为旧文件。只有独立账号沙箱允许反向同步，本机账号不回写用户的 CLI 目录。

| 环节 | 做法 |
|---|---|
| 为什么不能只换目录 | `agy` 用 `go-keyring` 存登录态，**系统钥匙串优先于目录文件**。只改 `--gemini-dir` 时，子目录里的 token 文件会被钥匙串里的主账号直接盖过 |
| 凭据隔离 | 每个账号一个独立 `$HOME`。macOS 的 security 框架按 `$HOME/Library/Keychains` 解析默认钥匙串，因此插件在账号沙箱里预建**空密码的独立 `login.keychain-db`**（`security create-keychain` + `set-keychain-settings`，不设自动锁）；`agy` 之后的所有 token 读写与刷新都落在该沙箱内，静默完成、不弹窗。**绝不调用 `security default-keychain -s`**，以免污染本机全局选择 |
| 目录布局 | `<插件 home>/accounts/<id>/home`（`$HOME`）、`gemini`（`--gemini-dir`，内含 `agy` 应用数据）、`workspace`（会话 cwd）；ACP 日志写在该账号自己的 `gemini/acp.log` |
| 登录 | 设置页点「登录」后插件以该账号沙箱启动 `agy acp --login`，把授权 URL 显示在面板里；浏览器授权后把授权码粘回面板即可完成，登录态由 `agy` 自己写入该账号钥匙串。面板里的**授权链接**和**终端命令**各自带一个复制按钮（复制成功后按钮转为绿色对勾），终端命令可作为兜底手动执行 |
| 账号来源 | `accounts` 列表就是账号的唯一来源：列表里带 `system: true` 的条目即「本机」账号（默认 id `default`），直接复用这台机器现有的登录与钥匙串，并始终启用；列表里没有这一条，就表示本机账号已被移除。其余账号同样由 `accounts` 声明 |
| 调度 | 额度感知双窗口轮询 + 会话粘性：同时识别每周与 5 小时窗口剩余比例；任一活跃窗口低于 `quotaSwitchThreshold`（默认 `5%`）且池内存在更充裕账号时，主动解绑粘性并轮询切到健康账号（所有账号均低于保留阈值但未归零时仍回退继续服务）；同优先级内按活跃会话数与剩余额度加权轮询，配额耗尽按**模型族**独立冷却并由后台定时轮询各已登录账号额度（低余量账号自动缩短刷新间隔，窗口重置到期后立即复查并解除冷却） |
| 切换 | 未输出时直接在同一步换号并按 DSH 历史重建会话。已输出思考或只读工具摘要时，存在可用备选则请求 `dsh-llm-retry` 在 100 毫秒后换号重试。取消后不再向备用账号发新请求。降级线路重答不冷却、不换号。全池冷却时报告各账号原因和最短等待时间 |
| 额度 | 识别 `Individual quota reached` 和 `You have exhausted your capacity on this model`，后者附带的许可核对提示不代表登录失效。按上游重置时间冷却，未提供时先冷却 10 分钟并请求刷新额度。瞬时限流有备选时按上游等待时间或 60 秒冷却，没有备选时交给 DSH 重试 |
| 鉴权 | `UNAUTHENTICATED`、`invalid_grant` 等登录错误暂停该账号，重新登录或主动复查成功后恢复。Google 要求验证（403 `VALIDATION_REQUIRED`）时切至其他可用账号，全部待验证时提示前往设置页验证，验证后下次对话或点击「已验证，重新检查」即可恢复 |
| 原生操作 | 已收到 ACP 完成通知且 DSH 记录了对应工具结果时，可携带结果继续。若原生命令、写入等可能已执行但结果未确认，额度、限流或登录失败时暂停并提示核对，不自动重放该步。有备选账号时返回 `NATIVE_ACTION_UNCERTAIN`，全池耗尽时保留 `QUOTA`。请核对执行结果并在下一条消息说明从哪里继续 |
| 内存 | 只有正在服务的账号持有 `agy acp` 前置进程，其余账号空闲后由回收器停掉（同一 `idleSessionTtlMs` 窗口），因此账号数不线性增加常驻内存 |
| 额度归属 | 药丸不再回答「上一个跑过的是谁」，而是按当前模型走调度器同一套规则（优先级/权重/会话粘性/账号自报目录/冷却）选出服务账号，只读该账号的窗口；账号自报目录里没有该模型时判为未开通，绝不拿同账号另一模型族的百分比顶替 |

在设置页的 Antigravity 卡片里可以：查看每个账号的邮箱、状态、冷却与在用会话数，启用/停用、添加、删除，以及逐个登录。当启用 `quotaSource: cloudcode` 返回 `403 VALIDATION_REQUIRED` 或对话触发 `Verify your account` 时，对应账号卡片会显示「需要验证」徽标、「去验证」按钮（有验证链接时调用系统浏览器打开验证页）、可复制的验证链接及「已验证，重新检查」按钮。

## 安装

前提：已安装官方 `agy` CLI（`>= 1.5.0`，旧版先执行 `agy update`）并在终端运行过一次完成登录。

### 方式一：直接从 GitHub 插件仓库子目录安装（预编译产物，免本地构建）

```sh
dsh plugin --profile web add "git+https://github.com/lili-luo/dsh-plugin-bundle.git#main&path:/dsh-llm-antigravity-acp"
```

### 方式二：从本地目录或源码仓库安装

```sh
cd plugins/dsh-llm-antigravity-acp
npm run build
cd ../..
pnpm dsh plugin --profile web add ./plugins/dsh-llm-antigravity-acp
```

重启 Web 后，在模型选择器的 **Antigravity** 分组中选择模型，并在右侧选择思考档位。模型和档位以当前账号的 ACP 或 Cloud Code 目录为准。使用 `visibleModels` 白名单的用户请同时检查供应商和账号两级是否勾选了 `gemini-helium`。

| 模型 | 模型 ID | 思考档位 |
|---|---|---|
| Gemini Helium | `gemini-helium` | Low / Medium / High / Extra (`xhigh`) |
| Gemini 4 Hydrogen | `gemini-4-hydrogen` | Low / Medium / High / XHigh |
| Gemini 4 Neon | `gemini-4-neon` | Low / Medium / High / XHigh |
| Gemini 4 Carbon | `gemini-4-carbon` | Low / Medium / High |
| Claude Opus 5.5 | `claude-opus-5-5` | Low / Medium / High / Max |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | Low / Medium / High / Max |

Helium 使用[共享 Gemini 额度](https://antigravity.google/docs/plans.md)，不占 Argon 独立额度。旧模型的速度阈值不套用到 Helium。

## 原生模式中的插话和工具步骤

使用 `native` 时，可在任务进行中通过 DSH 的「插话」补充文字或图片。在支持并发提示的 CLI 上，插话不会主动取消正在运行的内置工具；旧版明确拒绝并发时，插件会尝试在工具边界继续。定时任务变更通知、PTC 提示等被动上下文不主动触发插话。

「设置 → Antigravity → 原生工具分步显示」默认开启。`agy_native` 仅在宿主记录内置工具步骤，不会重复执行命令，也不会通过 MCP 暴露给 agy。等待后台子代理时，若已有正文、没有在途工具且静默约 2.5 秒，`wait_background` 会先提交当前回复，再等待后续进度或插话，不结束整个回合。关闭分步显示或宿主未提供镜像工具时，回退到行内工具记录。

## 上下文窗口

- **agy ≥ 1.5.32**：[官方 ACP 已支持压缩阈值](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.32)。插件默认以 512,000 为目标，通过 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 传给 ACP 子进程，不修改系统环境或 CLI 文件。已有环境变量可用 token 数、K/M 或百分比指定；账号设置只能收窄全局预算。
- **上限**：可选 256K、512K、750K，保留 900K 旧设置。依据[上游实测](https://github.com/google-antigravity/antigravity-cli/issues/2028#issuecomment-7839978128)，官方路径暂以 786,432 为保守上限；这不是所有模型都能达到的保证。[Antigravity 版 Helium](https://antigravity.google/docs/models.md) 按最高 512K 声明。更小的模型目录值和可调度账号上限仍优先。
- **旧版 CLI**：验证成功后按最多 1,048,576 声明；未验证时保守使用 256,000。设置页点「刷新」可重新检测。新版的压缩阈值不代表单条消息大小也改变了。
- **看哪里**：设置页是全局策略，输入框模型菜单是当前模型的声明窗口。`900K → 786K` 表示已保存 900K，实际按较小值声明。运行中的工具不会因调窗口而中断，待账号空闲后新请求使用新配置。用量弹层以最近一次请求为准，发送下一条消息后更新；DSH 压缩还会预留空间，可能早于 CLI 触发。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `provider` | `antigravity` | 路由 id |
| `displayName` | `Antigravity` | 模型菜单的分组显示别名，空值恢复默认（可即时修改） |
| `modelDisplayNames` | `{}` | 原始模型 ID → 显示别名映射，只影响展示（可即时修改） |
| `command` | 空 | `agy` 绝对路径；空则在 macOS / Linux 查找 `~/.local/bin/agy` 与 `PATH`，在 Windows 查找 `%LOCALAPPDATA%\agy\bin\agy.exe`、`~/.local/bin/agy.exe` 与 `PATH` |
| `home` | 空 | 隔离目录；空则 `$DSH_HOME/cache/antigravity-acp`。账号池也建在它下面 |
| `accounts` | `[]` | 账号列表，本机账号是其中 `system: true` 的条目。每条包含 `id`（限 `A-Z a-z 0-9 . _ -`，空则由插件分配并写回）、`displayName`（备注）、`home`（空则用 `<home>/accounts/<id>`）、`enabled`、`env`（可为该账号绑定独立代理等环境变量）、`visibleModels`（该账号可服务的模型，空则跟随供应商级）、`contextWindow`（该账号的窗口收窄值，`0` 跟随全局）、`priority` 与 `weight`（调度优先级与权重） |
| `contextWindow` | `0` | `0` 为自动，非零为请求值。全局、模型和账号限制见上方「上下文窗口」。 |
| `configVersion` | `0` | 配置结构版本，启动迁移后由插件写入当前值 |
| `defaultEffort` | `high` | 请求未带档位时的配置兜底，不在设置页展示 |
| `mirrorNativeSteps` | `true` | 原生模式显示独立工具步骤及后台等待检查点，下一回合生效 |
| `autoPatch` | `true` | 仅旧版 CLI 使用，agy 1.5.32 起跳过脚本 |
| `patchScript` | 空 | 解锁脚本；空则 `~/.gemini/antigravity/tools/agy-patch.py` |
| `maxLiveSessions` | `16` | 同时保留的 ACP 会话上限 |
| `idleSessionTtlMs` | `1800000` | 空闲会话回收时间 |
| `parkSettleMs` | `250` | 并行工具调用归并窗口 |
| `coldSwitchSettleMs` | `80` | 新建冷会话首次切换其他模型/档位（`session/set_config_option`）后发送首条 `session/prompt` 前的稳定等待毫秒数 |
| `relayAfterMs` | `85000` | 长耗时工具返回“仍在运行”中继提示前的等待时间（毫秒，`5000..165000`），用于在 Gemini 缓存 TTL 过期与 `agy` 180 秒上限前续期保活 |
| `degradeAction` | `truncation` | Gemini 4 旗舰（Hydrogen / Neon / Carbon / Argon）路由指纹的干预等级：`truncation` 只在 128K 截断时拒收重答，`observe` 只记录不干预，`legacy` 对任何降级判定都拒收（可即时修改） |
| `fastDecodeWallTps` | `{ hydrogen: 330, neon: 175, carbon: 130, argon: 120 }` | 「解码过快」信号的 wall 速度上限（tok/s），按模型族设置，填 `0` 关闭该族的这一信号（可即时修改） |
| `engineMode` | `native` | 工具执行方：`native`（默认）由 Antigravity 自带工具执行文件与命令操作，DSH 只补充子代理、技能、待办等不重叠的工具；`bridge` 由 DSH 执行全部工具（Antigravity 内置工具关闭）（可即时修改） |
| `promptCloak` | `true` | 提示词混淆：仅在 `engineMode: bridge`（DSH 执行）下生效并默认开启（替换 5 句已知特征英文并在 5 字母以上英文散文词中插入零宽空格），可在设置页关闭；`engineMode: native`（Antigravity 执行）下强制关闭且隐藏该设置项（可即时修改） |
| `quotaSource` | `cli` | 默认由本机 `agy` 查询额度；设为 `cloudcode` 则读取可用的本机 OAuth 凭据直连 Cloud Code 接口获取套餐档位与预拉取模型权限（可即时修改） |
| `quotaSwitchThreshold` | `5` | 额度切号阈值（`0..50` 整数百分比，默认 `5`）：每周或 5 小时任一活跃窗口剩余不高于该百分比且池内存在更充裕账号时，提前轮询切到其他账号；设为 `0` 时仅在归零或上游报额度耗尽时切号（可在设置页「额度切号」即时修改） |
| `weeklyWarmup` | `false` | 7 天周配额自动预热开关（默认关闭）：开启后每 5 分钟及配额刷新后检测满额且未开始倒计时的周配额组，通过 Cloud Code 直连发送 1 次极小额请求启动 7 天周期（成功冷却 6 天、失败冷却 1 小时，可即时修改） |
| `weeklyWarmupGroups` | `["gemini","argon","claude"]` | 参与 7 天周配额预热的配额组（至少保留 1 组，可在设置页即时修改） |
| `longDecodeContinuations` | `3` | 自动续写次数（仅在设置页「超长续写」即时修改） |
| `warmup` | `true` | 加载时启动进程并读取模型目录 |

启动时插件会把旧配置迁移到当前结构：账号级的 `families` 折算成该账号的 `visibleModels`；旧的 `systemProfile` 与 `useSystemAccount` 合并成 `accounts` 里带 `system: true` 的条目。迁移完成后，插件把归一化的 `accounts` 与 `configVersion` 在同一次设置写入中写回本插件；两者的值与当前一致时跳过写入，写入失败只记一条警告，本次启动照常使用内存里的迁移结果。配置文件里残留的 `useSystemAccount`、`systemProfile`、`families` 不再参与任何判断，可以手工删除。

## 限制

- Claude 依赖 ACP 客户端白名单。插件使用 `jetbrains.dsh` 标识换取第三方模型目录；若上游收紧该白名单，模型列表会退回 Gemini。
- 模型能否使用取决于实际账号；例如上游返回 `gemini-4-carbon-disabled` 时，该账号会显示「未开通」。
- Claude 的额度、速率限制和可用性随 Antigravity 套餐变化，插件不额外做路由或降级。
- Claude Sonnet 5.5 与 GPT-OSS 120B 仍可被已保存的会话选中并正常运行，但不会出现在模型选择器里。
- ACP 无采样参数通道，`temperature`、`stop`、`maxTokens` 不生效。
- 逐步精确用量依赖 Node 内置 `node:sqlite` 与 `agy` 本地会话库（`gen_metadata` 表，老版本为 `steps` 表）；若运行环境缺少二者，自动回退为轮末按调用次数归一化的 `TokenUsage`。
- `bridge` 模式下隔离目录通过 `dsh-bridge` 禁用全部内置工具，原生权限请求一律拒绝；`native` 模式下开放 `agy` 原生内置工具，并按当前会话 `sandbox:policy`（`read-only` / `workspace-write` / `danger-full-access`）逐次审批（`allow_once`）。
- 多账号的凭据隔离依赖「每个账号一个 `$HOME`」：macOS 使用独立钥匙串；Linux、Android 和 Windows 的独立账号强制使用各自的凭据文件。Windows 只有本机账号复用系统凭据管理器。
- 每个账号首次都需要一次浏览器授权；插件不会、也不能代替用户完成 Google 登录。

## 测试

```sh
npm run build && npm test
```

测试使用 `tests/fake-agy.mjs` 模拟 `agy acp` 与 MCP 客户端，覆盖流式思考与正文、精确用量、工具挂起与回填、并行工具、会话复用与重建、子代理并发、长时工具续等、追加输入、取消、长输出续写、辅助会话与图片输入。

多账号另有独立覆盖：`tests/accounts.test.mjs` 校验账号沙箱布局、环境隔离、空密码钥匙串创建与调度器（会话粘性、按族冷却、LRU 轮转）；`tests/multi-account.test.mjs` 端到端验证「某账号配额耗尽后同一步换号续跑」「冷却按模型族隔离」「池内全部耗尽时明确报错」「额度药丸读取服务该模型的账号」「Pro 账号对 Argon 显示未开通」；`tests/quota-focus.test.mjs` 逐条覆盖模型族与账号权限窗口的解析（Pro/Ultra、独立 Argon 桶、共享池、缺权限、旧版无权限信息）；`tests/failover-classification.test.mjs` 覆盖瞬时限流短冷却后换号、唯一账号限流时交还原始错误与 retry-after、降级线路失败时账号保持可用、不换号；`tests/pool-exhausted.test.mjs` 覆盖全部不可用时的逐账号原因与 retry-after；`tests/verification.test.mjs` 覆盖 Google `403 VALIDATION_REQUIRED` 验证链接校验、不回退 `agy /usage`、`AUTH` 错误归类、多账号换号与单账号验证后自动恢复；`tests/quota-rotation.test.mjs` 覆盖双窗口（每周 + 5 小时）额度识别、低余量主动切号与全低回退、流式 `Individual quota reached` 零泄漏拦截与重置时间解析、思考流吐出后快速可重试切号及 `quotaForModel` 跟随切号；`tests/degrade-fingerprint.test.mjs` 用真实会话回放校验 2048 分块缓存单独出现时不判降级，并校验 Carbon 与 Argon 走同一指纹；`tests/degrade-policy.test.mjs` 覆盖三档 `degradeAction`、Carbon 拦截与设置页即时切换；`tests/bridge-output-bound.test.mjs` 覆盖 `read` 分页与其他工具头尾截取后结果始终不超过 9,600 字节；`tests/native-engine.test.mjs` 覆盖 `engineMode: 'native'` 的参数切换、工作区 `cwd` 绑定、非重叠 MCP 工具过滤、多轮增量续写、`read-only` / `workspace-write` / `danger-full-access` 权限与软链边界校验、内置工具思考流摘要及 `useAiCredits` 同步；`tests/config-boot.test.mjs` 覆盖启动写回（首次写入、已是最新配置时跳过、写入失败只告警）、账号列表改动即时生效，以及账号列表为空时启动、报 `AUTH` 与重新加入账号后恢复服务；`tests/weekly-warmup.test.mjs` 覆盖 7 天周配额周期检测（空 `resetTime` / 临界重置 / 滑动 7 天满窗）、各族代表模型挑选、6 天成功 / 1 小时失败 / 4 小时手动冷却持久化、Cloud Code 预热报文与 400/5xx/403 处理、运行时自动/手动预热闭环与设置页交互。
