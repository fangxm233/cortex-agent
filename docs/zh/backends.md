# 后端 {#backends}

后端是 Cortex 对特定编程智能体的适配器。Cortex 不直接调用 LLM API，而是驱动一个编程智能体——Claude Code 以子进程运行，PI 以服务器进程内的会话运行——向其发送消息，并消费标准化的事件流。每个后端实现 `agent-server/src/agent-adapter/types.ts` 中定义的 `EngineAdapter` 接口。

## 支持的后端 {#supported-backends}

| 后端 | 状态 | 引擎 | 前置要求 | 功能级别 |
|---|---|---|---|---|
| Claude Code | 已支持 | `@anthropic-ai/claude-code` | `PATH` 上有 `claude` 可执行文件 | 完整 |
| PI | 已支持 | `@earendil-works/pi-coding-agent`，随服务器包一起安装 | 除已登录的 provider 外无其他要求 | 完整 |

## 后端如何工作 {#how-backends-work}

从一条消息到一个后端进程，涉及三个名词：**运行（run）**、**会话（session）**和**引擎（engine）**。

**运行**是一次用户请求的一次执行：一个对话回合、一个钩子注入的回合、一次编辑重试、一次 ask-user 续跑，或一个子智能体。`startRun`（`domain/runs/service.ts`）根据一个完全解析好的 `RunRequest`（引擎选择、提示、策略与上下文）以及观察它的 observer 打开一次运行，并返回 `AgentRun`（`domain/runs/run.ts`）；后者持有这次运行的事件流、取消与 steer 句柄和结果。

**会话**是运行所延续的对话身份：稳定的 Cortex session id、后端自身的 resume id、它的引擎选择，以及它绑定的频道。会话拥有它恢复进去的那个引擎。运行复用其会话池中的引擎；钩子注入的回合有自己的 engine key 与引擎。

**引擎**就是后端进程本身——池化的 `claude` 子进程，或进程内的 PI SDK 会话。`SessionEngines`（`domain/runs/engines.ts`）是池化引擎的唯一持有者：`acquire(spec)` 在该 spec 的 engine key 对应的会话仍存活、且由同一 session identity 打开时复用它，否则将其退休并新开一个。适配器是无状态的；它依据 `EngineSpec` 打开一个会话，并翻译该会话发出的内容。

配置每次运行只解析一次。`resolveRunSelection`（`domain/runs/config-resolver.ts`）依次使用显式请求的完整选择、会话记录的选择、频道选择、`models.json` 的 `default`。选择提供后端、模型、provider、connection 与思考档位。`buildEngineSpec`（`domain/runs/engine-spec.ts`）生成后端中立的 `EngineSpec`，适配器将其转换成 Claude Code 的命令行参数或进程内 PI 的 session options。每次运行使用一个引擎选择。

此后引擎发出一条 `RunEvent` 流（`agent-adapter/run-events.ts`）。每个适配器把其后端的原生事件翻译成 `agent-adapter/normalize/` 中声明的 `NormalizedEvent` 形状，`toRunEvent` 再为它们标上运行的阶段，因此运行层永远不需要知道运行的是哪个后端。

**一次运行比它的回合活得更久。** 后台任务完成时，Claude 会自己开一个回合，所以一次运行有两个结束，而且都在同一条流上。*前台结果*是对这次请求的回答：后端一跑完回合它就落定，`await run.result` 交给界面的就是它——回复会被渲染，状态消息可以进入等待状态，而此时运行仍然活着。*settled 结果*是把每一次续跑都合并进来的整次运行，终态记账、执行记录和成本归属读的是它。前台结果之后如何处理由策略决定（`RunRequest.policy.background`）：交互式回合为续跑保持会话打开（`hold`）；无法产生续跑、或调用方用不到续跑的运行，在第一个结果就结束（`none`）。

有界的是等待本身，不是工作。`ContinuationPhase`（`agent-adapter/continuation-phase.ts`）为后端报告已完成但从未通知的工作设置一个宽限计时器（`CORTEX_BG_GRACE_S`，90 秒），为仍在运行的工作设置一个上限（`CORTEX_BG_WAIT_MAX_S`，30 分钟）；两个默认值都在 `agent-adapter/bg-wait.ts` 中。宽限到期会结束这次运行；上限到期只结束*等待*——一个跑了一小时的隧道或监控任务，完成时它的续跑仍然会流进同一个会话。

## 功能矩阵 {#feature-matrix}

Cortex 定义了后端可能支持的四种能力。编排层在尝试后端特定操作之前检查这些能力。

| 能力 | Claude Code | PI | 描述 |
|---|---|---|---|
| `mid-turn-inject` | 是 | 是 | 向正在进行的回合注入用户输入 |
| `usage` | 否 | 是 | 从拉取源或推送缓存报告限定范围的 provider 用量 |
| `background-continuation` | 是 | 否 | 在前台结果之后自行开启一个续跑回合 |
| `subagents` | 是 | 是 | 承载被委派的子智能体，其事件流式归入父回合并计入父回合费用 |

## Claude Code {#claude-code}

参考后端。每个会话运行一个持久化的 `claude -p` 进程，以 stream-json 输入输出。Cortex 按 session key 池化该进程，并通过同一 NDJSON 流发送后续回合，直到会话被关闭、超时或其 spawn identity 改变。

Claude Code 会话按 engine key 池化以复用（`SessionEngines`，`domain/runs/engines.ts`）。每个回合的费用是 CLI 自身累计 `total_cost_usd` 的增量，从恢复的会话起始时的累计值开始计算（参见[费用报告](#cost-reporting)）。

Cortex 启动的每个 `claude` 进程都以 `CLAUDE_CONFIG_DIR=$CORTEX_HOME/data/claude` 运行，这是 Cortex 自己的 Claude Code 配置目录，因此它的 transcript、用户设置、plugin 和登录都与使用 `~/.claude` 的终端 `claude` 分开。pinned 基准测试 trial 保留其自身环境指定的配置目录。该目录、从 `~/.claude/settings.json` 的一次性 seed，以及 plugin 安装命令见[配置 → Claude Code 配置目录](./configuration.md#claude-code-config-directory)。session-retention 协调器让该目录的 `cleanupPeriodDays` 与运行时设置 `sessionRetentionDays` 保持一致，其余键保持原样。

Cortex 启动 `claude` 时关闭了 Claude Code 自带的自动更新，因此 CLI 会一直停在已安装的版本，直到主动更新。**设置 → 高级 → 更新** 显示已安装和最新的 Claude Code 版本，并对服务器所用的 `claude` 运行 `claude update`，无论它是原生安装还是通过包管理器安装。当模型需要更新的 Claude Code（`Claude Code X does not support this model; version Y or newer is required`）时，Web 对话里的错误卡片带有 **更新 Claude Code** 按钮；Slack、飞书和没有对话的运行则按所需版本各发一条管理通知。更新完成后，每个空闲会话在下一回合换到新的 `claude` 进程并恢复其 transcript；正在运行的回合在它启动时的进程上跑完。失败的消息不会自动重发。

## PI {#pi}

PI 在 Cortex 服务器进程内运行。引擎（`@earendil-works/pi-coding-agent`）打包在发布的服务器包中，因此既不需要单独安装 `pi` 命令行，也没有 PI 进程需要看管。`agent-server/src/core/pi-sdk.ts` 每个守护进程只导入一次 SDK——在第一次 PI 会话或 provider 扫描时导入，因为入口会拉起全部 provider 客户端——之后所有 PI 会话都由这一个句柄创建。

**会话。** 每个 Cortex 会话跑在一个 PI SDK `AgentSession` 上。`session-options.ts` 把 spawn 配置解析成 session request，`runtime.ts` 据此构建会话：为工作目录创建 `SettingsManager`，创建读取 PI 自己的 `auth.json` 与 Cortex 私有 PI agent 目录中 `models.json` 的 `ModelRuntime`，再依次调用 `createAgentSessionServices` 与 `createAgentSessionFromServices`。会话按 session key 池化并跨回合复用。spawn identity 改变时池中会话会被退休——模型、工具面或 MCP 集合的变化无法应用到活着的会话上——空闲或被显式 teardown 关闭时同样退休。`pi-session.ts` 负责回合循环、经 SDK steer 路径的回合中插话、compaction，以及把活会话重新指向另一份 transcript。恢复时给出 session id 或 transcript 路径；`session-files.ts` 把 id 映射到对应文件。Transcript 写在 `$CORTEX_HOME/logs/sessions-pi/` 下。

**回合内压缩。** 一个 Cortex 回合就是一整个 PI agent loop，所以工具驱动的长回合必须能在 loop 内部压缩。PI 自己就会做：工具结果落定之后、下一次 assistant 回复之前，如果上下文已越过 `contextWindow - reserveTokens` 就压缩，然后继续同一次运行，因此回合不会被中止，仍是同一个 Cortex 回合。Cortex 只负责设定阈值——`piCompactReserveTokens`（默认 16384，即 PI 自己的默认值）会在会话创建时写进私有 agent 目录的 `settings.json`，余量越大 PI 压缩得越早，留下的工作空间也越多。Claude 不需要这些：CLI 自己就会在回合内压缩。

**上下文上限。** `maxContextTokens` 限制两个后端所有模型的可用窗口。Claude 以 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 接收它。在 PI 上，Cortex 不改模型自身的窗口（PI 还用它判断溢出），而是把 `runtime-settings.ts` 上报的余量加上窗口超出上限的部分。于是 PI 在 `cap - piCompactReserveTokens` 处压缩；余量最多取上限的一半，避免余量过大导致每个回合都压缩。

**Cortex 的粘合层。** Cortex 附加的一切都是按会话在 `extensions.ts` 中装配的一组 inline PI extension：

- **图片优先**（`image-first.ts`）——在每次请求中把工具结果里的图片移到文本之前。
- **MCP 桥接**（`mcp-bridge.ts`）——把按 composition 限定的 Cortex 工具 bundle 以进程内方式经一对内存 MCP transport 提供出来，并绑定到专为该会话构建的 tool context。被指派的 plugin MCP server 仍各自保有独立的 stdio 子进程或远程连接。
- **工具垫片**（`tool-shims.ts`）——注册 PI 本地的 `web_fetch`、`web_search` 与 `todo_write` 工具，每个都按其 Claude 名称（`WebFetch`、`WebSearch`、`TodoWrite`）受会话的工具允许列表约束；在会话可以委派时，还注册 `agent` 与 `agent_stop` 委派工具（参见[子智能体](#subagents)）。
- **带描述的 bash**（`bash-description.ts`）——用一个额外接受可选 `description` 参数的 `bash` 替换 PI 自带的 `bash`，与 Claude Code 的 `Bash` 一致，聊天界面借此说明命令的用途。命令仍由 PI 按会话的 shell 设置构建和执行；未启用 `bash` 的会话不会得到它。文本超过 30,000 字符的结果不进入模型上下文，做法与 Claude Code 相同（`bash-output-cap.ts`）：完整输出写入 `workspace/outputs/<sessionId>/tool-results/<toolCallId>.txt`，随会话一起删除；模型看到的是一行注明大小和该路径的说明，加上开头和结尾各 1KB。若 PI 已把输出截到最后 50KB / 2000 行，预览改为指向 PI 自己的完整输出文件。错误结果遵循同样的规则，details、结构化输出和非文本内容保持不变。
- **钩子桥接**（`hook-bridge.ts`）——把钩子注册表中面向 `pi` 后端的条目挂成 PI 原生事件处理器，Cortex 钩子脚本因此能看到 PI 的工具事件。参见 [hooks.md](./hooks.md)。
- **额度探针**（`quota-probe.ts`）——从响应头读取 provider 额度（Codex 在每次响应中公布用量），并把每次读数连同响应的 HTTP 状态交给限流器。
- **额度停止**（`quota-stop.ts`）——账号超过停止阈值时，在每个调用了工具的轮次结束处中止下一次 provider 请求；见[5 小时停止阈值](./configuration.md#five-hour-stop-threshold)。

系统提示覆盖、追加提示与 Cortex 插件 skill 目录都是 session options（`systemPrompt`、`appendSystemPrompt`、`additionalSkillPaths`），而不是命令行标志。

**交互工具。** 用户发起的直接 PI 会话会把 interaction bundle 加入其进程内的 Cortex 工具集，因此 PI 暴露与 Claude TUI、Claude print 相同的 `cortex_ask_user`、`cortex_plan_enter` 与 `cortex_plan_exit` 工具。它们的对话框走 PI 的 extension UI 协议，由 `ui-context.ts` 在服务器内应答；参见 [safety-and-approvals.md](./safety-and-approvals.md)。

**缓存预热。** Cortex 在主会话和子智能体会话中都关闭 PI 的自动 prompt-cache 预热。provider 的普通提示缓存仍可使用；Cortex 不会额外发起用量不在其费用统计之内的预热请求。这是运行时覆盖，不会改动终端 PI 的设置。

**凭据。** PI 的 provider 凭据由 Cortex 管理——聊天里的 `!login pi`，或网页端的**设置 → 账号**——并保存在 PI 自己的认证文件 `~/.pi/agent/auth.json` 中；具名的 PI [账号](#accounts)有自己的认证文件 `$CORTEX_HOME/data/pi-accounts/<id>/auth.json`。Cortex 的会话直接用这份文件认证，PI 在会话中刷新的 token 因此写回所有读取方都能看到的地方；Cortex 还从 `~/.pi/agent/models.json` 读取用户自定义的 provider。因此同时装有终端 `pi` CLI 的安装与 Cortex 共用同一份凭据和同一份 provider catalog。Cortex 自己的[连接](./configuration.md#configconnectionsjson)叠加在其上：agent 目录的 `models.json` 还会写入被连接覆盖了 base URL 的内置 provider 和自定义 provider，并带上各自的密钥，对这些 provider 而言它们优先于 PI 自己的凭据。其余内置 provider 用 PI 自己的凭据直接连接各自的厂商。

PI transcript 的保留基于文件系统。活跃的 PI 后端 session id 在保留扫描中受保护，而 `$CORTEX_HOME/logs/sessions-pi/` 下的孤立 transcript bundle 只有在超过保留截止线后仍无引用、且经过第二轮确认扫描后才会删除。

PI provider 名称与 Cortex 后端名称相互独立。特别地，`openai-codex` 是受支持的 PI provider（包括 `openai-codex-responses` API kind）；使用它的引擎选择须设置 `"backend": "pi"`。

## 子智能体 {#subagents}

两个后端通过同一个工具、同一张角色表和同一个 runner 进行委派，且任一后端都可以做父端或子端。Claude 的回合可以把工作交给 PI 模型，PI 的回合也可以交给 Claude。

**工具。** PI 在进程内注册 `agent` 与 `agent_stop`。Claude 以 MCP 工具形式拿到同一对工具（`mcp__cortex-core__agent`、`mcp__cortex-core__agent_stop`），同时它内置的 `Agent` 工具会在每次 spawn 时被剥离，因此不存在守护进程看不见的第二条委派路径。一次调用可以跑单个任务、最多八个并行任务，或最多八个串行任务；串行提示里的 `{previous}` 会被替换成上一环的输出。

**角色。** 角色是带 YAML frontmatter 的 markdown 文件。`explore`、`general-purpose` 与 `plan` 是内置角色，从安装目录的 `agent-server/defaults/agents/` 读取；`$CORTEX_HOME/config/agents/` 中的文件新增一个角色，或替换同名的内置角色，删除该文件即恢复内置角色。角色正文追加到子会话的系统提示。其 frontmatter 必须设置 `name` 与 `description`——缺少它们的文件会被忽略——并可以设置：

| 键 | 含义 |
|---|---|
| `tools` | 规范工具名，翻译成各后端自己的拼写 |
| `model` | PI 子智能体用 `provider/model[:thinking]`，Claude 子智能体用裸模型 id |
| `backend` | `claude` 或 `pi`；不填表示"父端运行的是哪个就用哪个" |

当 `$CORTEX_HOME/config/agents/` 尚不存在时，Cortex 私有 PI agent 目录内 `agents/` 目录中的角色会在启动时被移入其中，该目录随后被改名为 `agents.migrated`，这样在那里做的修改不会悄无声息地毫无效果。

**模型如何选定。** 模型依次取任务显式给出的 `model`、角色的 `model`，最后是父端自己的模型——但最后一项仅在子端与父端运行同一后端时适用，因为 Claude 的模型 id 对 PI 毫无意义，PI 的 `provider/model` 对 Claude 亦然。Claude 子端没有显式模型或同后端父端模型时，使用 Claude 后端默认值（配置默认值属于 Claude 时用它，否则用第一个 Claude 收藏）。Claude 子端沿用 Claude 父端的连接；PI 父端创建 Claude 子端时使用该 Claude 默认值的连接，需要事先配置 Claude 默认值或收藏。任务显式指定的模型必须通过[委托策略](./configuration.md#delegation-policy)；指定了策略不允许的模型时，整个调用在任何子任务启动前失败，并列出可以改用的模型。角色的模型和父端的模型从不检查。

**调用方能看到什么。** `subagent_type`、`model` 与 `backend` 三个字段的描述在注册工具时按本机实际拥有的内容生成，而不是写死。角色取自实时的角色表——内置角色叠加上 `$CORTEX_HOME/config/agents/`——因此你新增的角色在下一个会话就会出现。模型由守护进程提供：它把模型目录中的 Claude 模型和缓存的 PI 扫描得到的 provider/model 对经 spawn 环境交给每个会话，只保留[委托策略](./configuration.md#delegation-policy)允许的部分；会话自己的 Claude 模型总会列出。缓存为空只意味着暂时还列不出 PI 模型——不会为了装饰一次 spawn 而触发扫描。角色和模型各自有字符预算，超出部分渲染为 `(+N more)`。这些列表是快照，会话中途不会变化。策略本身在调用指定模型时检查，因此列表只是指引而非关卡：`"allow": "all"` 时，未列出的模型 id 仍会被接受并透传。一无所知时，描述回退到通用措辞，工具不会因为缺少 catalog 而失败。

**隔离。** `pi` 子端是一个不写 transcript、headless 运行的嵌套进程内会话。`claude` 子端是一次冻结的一次性 `claude` 运行：没有可恢复的会话、没有钩子、没有环境规则、没有 transcript 日志。无论哪种，子端的 MCP 面都是去掉委派工具后的 `cortex-core` bundle，因此不能继续向下扇出。

**干净子端。** 带 `clean: true` 的任务在一个新建的 `$CORTEX_HOME/workspaces/sub-<run>-<index>/` 文件夹里运行，遵循[干净会话](./configuration.md#clean-mode)的规则：不从该文件夹或其祖先目录加载 `AGENTS.md`，角色提示词之后附上工作区说明。`files` 列出文件或目录——绝对路径、`~` 开头，或相对父端工作目录——在子端启动前复制进它的 `inputs/`。列了任何文件就意味着 `clean`；任一路径不存在时，整个调用在任何子端启动前就被拒绝。干净会话的每个子端都是干净的，并在该会话自己的工作区里工作，它的 `files` 复制进同一个 `inputs/`。干净子端的任务说明必须自成一体：用 `inputs/<name>` 指称给它的文件。它的结果以 `Workspace: <path>` 结尾，那就是它放产出的文件夹；它在 transcript 里的块会标记为干净。

**允许访问的路径。** `allow` 授予子端在工作区之外就地使用的路径：每项为 `{ path, device?, write? }`，`write` 默认 true；服务器上的路径可以是绝对路径、`~` 开头或相对父端工作目录；`device` 指定已连接设备，子端用远程工具访问其上的路径。智能体被要求只传用户授权过的路径。干净会话的每个子端还会拿到该会话的[允许访问清单](./configuration.md#authorized-paths)，在调用时读取；两边都列出的路径，以会话清单的权限为准。有授权路径的子端会在任务之前收到一个 `[Authorized Paths]` 块。非干净子端也会收到同样的清单，此时它只起说明作用。

**父端看到什么。** 子端的工具调用、结果与文本会流入父端的实时 transcript 并归属到该子智能体，其 token 用量并入父端。归属是 best-effort：父回合已经结束的运行只是停止推送，答案照样返回。

**后台运行。** `run_in_background: true` 会立刻返回一个 `agent_id`。Cortex 在运行期间保持会话打开——停止按钮够得到它，延迟的守护进程重启也会等它——并在答案就绪时作为一个普通回合投递；如果此时有回合在跑，就并入那个回合。`agent_stop` 提前取消运行并丢弃已产出的内容。停止一个会话也会停掉它委派出去的运行，前台和后台都一样：子端不会比请求它的回合活得更久。

## 远程登录 {#remote-login}

无需 SSH 登录 Cortex 主机，也可以远程完成后端登录。同一登录流程有三个渠道入口：

| 渠道 | 入口 | 交互方式 |
|---|---|---|
| Slack | 发送 `!login`、`!login cc [账号]` 或 `!login pi [provider [账号]]` | 选择器和 secret 输入在 Slack modal 中打开；授权链接发送到频道。 |
| 飞书 | 发送 `!login`、`!login cc [账号]` 或 `!login pi [provider [账号]]` | 选择器和 secret 输入使用内联卡片表单；授权链接发送到聊天。 |
| Web（桌面与移动端） | 桌面端：打开**设置 → 账号**。移动端：点击**设置 → 账号**，进入 `/m/settings/accounts`。 | 账号分区展示 Claude Code 凭据与全部 PI provider，各自带上它们的[账号](#accounts)、状态及登录/登出操作，登录打开同一套选择器式流程。 |

聊天命令形式如下：

```text
!login
!login status
!login cc
!login cc <账号>
!login pi
!login pi <provider>
!login pi <provider> <账号>
!login custom
```

`!login custom` 管理没有登录流程的自建端点；见下文[自定义 provider](#custom-providers)。

无参数的 `!login` 与 `!login status` 都显示认证状态总览，每个账号一行。`!login cc` 选择 Claude Code。`!login pi` 打开 PI provider 选择器；附带 provider 时跳过该选择器。末尾再加账号 id 或名称时，重新登录的是这个[账号](#accounts)，而不是默认登录。provider 支持多种认证类型时，认证类型同样在交互中选择。不要在命令后追加 `oauth`、API key、授权码或 provider 专用的 OAuth 参数。

同一个账号同时最多只有一个进行中的登录。发起登录会取消该账号尚未结束的登录，无论它由哪个渠道发起；除非那次登录已在保存提交的凭据，此时新的发起会被拒绝，直到它结束。登录失败时，先显示 Cortex 的提示，再附上 provider 自身原因的第一行。

只有当已安装 PI provider 的 `provider.auth.oauth.login` 是函数时，才提供 OAuth。清单从已安装的 PI 运行时中发现，因此只支持 API key 的 provider 不会显示无法使用的 OAuth 选项。Claude Code 同样通过选择器提供 API key 与订阅两种选项。

对于 Claude Code 订阅，Cortex 针对自己的 Claude 配置目录启动 `claude auth login --claudeai`，把命令输出的授权 URL 发送到发起渠道，并把返回的 code 写入该命令的标准输入。OAuth 交换和凭据持久化由 Claude Code 负责。只有在清空认证相关环境变量后执行的 `claude auth status --json` 报告 `loggedIn: true` 时，Cortex 才把流程标记为完成；它从不读取或保存最终的 token。订阅登出同样交给 `claude auth logout`，并验证登出后的状态。Claude Code 未登录期间，环境变量或 `config/.env` 里旧版由 Cortex 管理的订阅 token 就是订阅实际使用的凭据：账号把它显示为当前凭据、状态未知，可以删除。Claude 一旦拥有凭据，这个 token 就不再使用。

运行中的后端报告认证过期时，Cortex 会发送一张点名 provider 和账号的卡片，提供该账号的一键重新登录，并预填失败的那种认证方式：对 Claude Code，运行使用 `api` 连接时是 API key，否则是订阅。该登录进行中时，按钮会重新打开它；登录失败、被取消或过期后，按钮会发起一次新的登录。每日过期扫描检查使用中的账号，并对即将过期、已过期或缺失的凭据发送同一种可操作提醒。若某个 provider 在提醒窗口内已被运行时通知报告过，每日扫描会跳过它，因此定时预警不会重复你刚收到的通知。反方向是有意为之：运行时失败总会通知，即使每日扫描之前已对该 provider 预警过，因为会话中的失败正是你那一刻最需要的消息。

在主机上做只读状态检查，可运行：

```bash
cortex auth status
cortex auth status --json
```

文本形式是简洁总览；`--json` 返回完整的归一化状态快照。两者都不包含凭据。精确命令契约参见 [CLI 参考](./cli-reference.md#cortex)。

## 账号 {#accounts}

一个 provider 可以登录多个账号——例如个人的 Claude Max 订阅加上学校或团队的订阅，或者 PI 上的第二个 ChatGPT 套餐、第二把 DeepSeek key。Cortex 为 provider 保存的那个登录是它的**默认账号**；其余每个账号都是**具名账号**，名称由你来取。

**添加账号。** 在 **设置 → 账号** 中，Claude Code 分组底部或已连接的 PI provider 下方的 **+ 添加账号** 先让你填名称，再打开常规的登录对话框。PI provider 同时支持 API key 和 OAuth 时，会先让你选一种。Cortex 由名称生成账号 id（`School Team` 生成 `school-team`），聊天命令和 `config/connections.json` 用的都是这个 id。id 在同一个后端内唯一，PI 账号的 id 不会是任何 PI provider 的名字。首次登录成功后账号才存在：首次登录失败或被取消时不会留下任何东西。账号只在网页端添加；聊天里只能重新登录已有的账号。

**管理账号。** 每个账号一行，显示名称、已登录账号的邮箱和套餐以及登录状态，提供 **刷新**、**重新登录**、**登出** 和 **删除**。访问令牌在使用时由 Claude Code 或 PI 自动续期；**刷新** 会立即为订阅或 OAuth 登录续期，并说明这个登录是否仍然有效。厂商拒绝续期的登录显示为 **已过期**，需要重新登录。provider 有了具名账号之后，它的默认登录会带上 **默认** 标记。登出的账号仍保留在列表里，可以之后再登录；删除账号需要先确认，删除时会先登出再移除。选了已登出、已过期或已删除账号的会话、定时任务和默认设置，改用默认账号运行；网页对话的登录需要重新登录时，会在对话里说明。在聊天中，`!login status` 列出所有账号及其 id，`!login cc <账号>` 和 `!login pi <provider> <账号>` 按 id 或名称重新登录某个账号，`!connection <id>` 把频道切到这个账号。

**选择账号。** 账号就是一个[连接](#per-session-model-thinking-level-and-route)：输入框的 **连接** 行按名称列出账号，**设置 → 模型** 也可以把默认模型固定到某个账号。换账号时会在该账号的登录上启动新的 Claude Code 进程或 PI 会话。所有 Claude 账号共用同一份 transcript，所以对话会从原处继续；在新账号上的第一轮会重新写入 prompt cache。

**账号里有什么。** 具名 Claude 账号的登录保存在它自己的 Claude Code 配置目录里。PI 账号的登录保存在它自己的认证文件里，其余设置都沿用它的 provider，包括 provider 连接设置的 base URL，但不用连接的 key：provider 前面若有中转，中转收到的是账号自己的 key。

**各自的额度。** 每个账号都有自己的用量行、额度读数、储备重置和限流窗口；按量计费的 PI 账号，花费也单独一行，例如 **DeepSeek (Work)**。一个账号达到限额时，只暂停跑在它上面的工作。

**限流时换账号。** 打开 **限流时自动切换账号**（**设置 → 高级**，即 [`accountFailover`](./configuration.md#configsettingsjson) 设置，默认关闭）后，对话所用的登录被限流时不再等待，而是换到同一 provider 的另一个登录上运行：默认登录或其他账号，要求计费方式相同、能运行当前模型、自身没有被限流。因限流结束的一轮会马上在这个登录上续跑。对话第一次换登录时，Web 聊天会说明换到了哪个登录；对话保存的选择不变，原登录恢复后自动换回。key 连接不参与切换，订阅不会换成 API key。所有登录都被限流时，对话会等待，其中任何一个先恢复（自己的或别的）就马上在它上面续跑。

## 自定义 provider {#custom-providers}

自定义 provider 指 PI 没有内置定义的端点：本地推理服务、实验室的 GPU 机器，或公司代理。它没有登录流程——没有厂商可供认证——所以它是被定义出来的而不是登录进去的，管理入口与其他一切相同，共三处：

| 入口 | 用法 |
|---|---|
| CLI | `cortex auth provider list \| add \| remove` |
| Web（桌面与移动端） | **设置 → 账号 → 连接** |
| Slack / 飞书 | `!login custom [list \| add <name> <api> <url> <model…> \| remove <name>]` |

网页端的 **连接** 分区列出 Cortex 存储的所有连接：Claude 端点（API key 与中转）、PI 内置 provider 的 base URL 覆盖，以及自定义 provider。每行只显示密钥提示，不显示密钥本身。**新建连接** 时选择三种类型之一；名称之后不可修改。Claude 的 `api` 行与 Claude Code 分区里的 API key 槽位是同一条记录，在任一处编辑或删除都会反映到另一处。删除 Claude 连接后，使用它的会话改用默认连接；删除覆盖后，该 provider 的请求改回使用它自带的端点和登录。

内置 provider 的覆盖也可以在填写密钥的地方设置：PI provider 的 API key 登录会显示 **端点** 字段，预填该 provider 自带的 URL；改动过的 URL 会在提交密钥之前保存为该 provider 的覆盖。之后可以在 **设置 → 账号** 里已登录 provider 那一行点 **端点** 修改，无需重新登录；**恢复默认** 会换回 provider 自带的 URL。一个 provider 只有一个端点，所以改动对它的默认登录和其下添加的所有账号都生效。

一条定义需要四样东西：名称、端点使用的请求协议（`anthropic-messages`、`openai-completions`、`openai-responses` 或 `google-generative-ai`）、上游 URL，以及至少一个模型 id。上游密钥可选，有些端点不需要密钥。

保存时，定义连同密钥作为一条 PI 连接存入 [`config/connections.json`](./configuration.md#configconnectionsjson)。每个 PI 会话拿到一份 `models.json`，其中只有自定义 provider 和被连接覆盖了 base URL 的内置 provider，并带上各自的密钥；PI 直接调用该端点。改动在下一次 spawn 时生效，无需重启。

聊天命令刻意不提供密钥参数：频道记录不适合放密钥。请用 CLI 的 `--key -`（从标准输入读取）或 Web 表单添加密钥，两者都不会把它留在任何记录里。

要使用自定义 provider，在模型选择器中选择它的模型，或输入 `!model my-vllm/Model-27B`。可将模型加入收藏，并在需要时设为默认（见 [configuration.md](./configuration.md#modelsjson)）。删除 provider 会移除它的连接；请先把使用它的会话、默认模型、收藏和定时任务改到其他 provider。

## 选择后端 {#selecting-a-backend}

每个会话保存完整的引擎选择：`backend`、`provider`、`model`、`thinking` 和 `connection`。`backend` 为 `claude` 或 `pi`；Claude 的 provider 为 null，PI 则必须指定 provider id，用于选择请求协议和 endpoint。`connection` 指明 Claude 会话使用哪个 Claude 连接；PI 的 provider 本身就是它的连接，因此该字段为 null。默认选择与收藏保存在 [`config/models.json`](./configuration.md#modelsjson)。

`!backend <claude|pi>` 在配置的默认选择属于目标后端时使用它，否则使用该后端的第一个收藏及其记住的设置。两者都没有时，需要先收藏该后端的一个模型。有历史的对话不能切换后端；需要新建会话。

## 按会话选择模型、思考档位与连接 {#per-session-model-thinking-level-and-route}

Web 和移动端输入框的引擎选择器在根层列出收藏模型，显示模型名与记住的思考档位，按 backend 和 provider 分组。打开完整模型列表可选择其他模型，也可用每行的星标收藏或取消收藏。思考档位包含默认选项，保存为 `null`，由后端决定。`/model` 打开模型选择。执行环境是独立选项，见 [configuration.md](./configuration.md#choosing-an-environment-per-conversation)。

选择保存在会话上。选模型会恢复该模型记住的思考档位（没有记忆时为 null）；用户修改选择时更新这份记忆。新建 Web 对话从本机上一次选定的引擎开始。

有历史的对话不能切换后端。选择器会禁用另一后端的模型；新草稿可以任选后端。

**连接**是对话使用本机的哪一个登录或端点。对 Claude Code 来说，是订阅、具名[账号](#accounts)、API key，或在 **设置 → 账号** 中添加的中转或本地端点。账号按名称显示，订阅按它登录的 email 显示（拿不到时显示 **Claude 订阅**）。当前模型有多于一个连接可用，或它的某个登录需要重新登录时，选择器显示连接行：这个登录会留在列表里，选中它就会打开登录。其中 **默认** 一项不指定连接：每次运行时，默认连接（已登录订阅时即订阅）能运行该模型就用它，否则用第一个能运行的连接。自带模型列表的连接只运行列表里的模型。换模型时，已选的连接若能运行新模型就保留。已选连接之后被删除、或所选账号已登出、已过期时，回退到默认连接，对话不会因此失败。对 PI 来说，provider 本身就是连接：provider 有了已登录的具名账号后才显示连接行，列出 **默认**（provider 自己的登录）和这些账号。换成其他 provider 的模型时回到默认。Claude Code 与 PI 内置的 `anthropic` provider 是两条独立的条目：PI 的 provider 使用 PI 自己的 Anthropic 凭据，两者都登录时，各自的模型、收藏、额度和限流互不混用。

模型目录列出各后端与 PI provider 的模型：Claude 的来自 Anthropic Models API 加上各连接自带的模型列表，PI 的来自它自己的扫描，含自定义 provider。思考档位优先取来源报告的模型自身档位，否则取后端的值域。

**设置 → 模型** 管理默认模型与收藏列表。默认模型有多于一个连接可用时，这里也能设置默认模型使用的连接。平台频道通过以下命令使用同样的选择规则：

| 命令 | 作用 |
|---|---|
| `!model` | 显示当前选择与收藏，并提供收藏按钮 |
| `!model <id>` | 在当前后端选择模型 |
| `!model <provider/model>` | 指定 provider 选择 PI 模型 |
| `!model reset` | 恢复完整的配置默认选择 |
| `!thinking [level]` | 查看或设置思考档位 |
| `!thinking reset` | 将 thinking 设为 null，使用后端默认值 |
| `!connection [id\|reset]` | 按 id 查看或设置 Claude 连接或账号；`reset` 回到默认连接。`!mode` 为别名 |

## 思考档位 {#thinking-level}

`thinking` 使用后端原生值域设置推理深度。Claude Code 接受 `low`/`medium`/`high`/`xhigh`/`max`，以 `--effort` 传入。PI 接受 `off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`，作为会话的思考档位传入。值为 null 时使用后端默认值。所选模型不支持的档位会由 PI 收敛到最接近的支持档位。

## 用量限流与自动恢复 {#usage-limit-throttling-and-auto-resume}

Cortex 按 provider 和账号跟踪滚动用量窗口。provider 标识是不透明字符串，因此限流器可以跟踪任意数量的 provider，无需固定的 provider 枚举。provider 的每个账号——默认登录、具名[账号](#accounts)或 key 连接——各自保有窗口类型和重置时间，因此一个账号达到限额时，只暂停跑在它上面的工作，也不会阻塞恰好使用同名连接的另一个 provider。provider 服务本身故障时，它的所有账号一起暂停。限流详情里每个账号一行，放行某一行只解除这个账号；见[查看与放行暂停](./configuration.md#seeing-and-releasing-a-pause)。

这套策略在 [`config/settings.json`](./configuration.md#configsettingsjson) 中以 `providerRateLimits` 配置，它是一个以 provider id 为键的对象。每个 provider 可以有一个由 `{ type, label?, enabled, threshold?, stopThreshold? }` 条目组成的 `windows` 数组，因此 5 小时、weekly、含超额 weekly、Codex 主/次窗口以及带标签的模型窗口都能独立配置。这些条目作用于该 provider 的所有账号；以 connection id 为键的 `accounts` 对象（默认登录为 `subscription`）可以给单个账号设置自己的 `windows`，对该账号优先生效。`threshold` 是大于 `0` 且不超过 `1` 的比率；省略时，weekly 窗口（`seven_day`、`seven_day_overage_included`）使用 `0.95`，其他所有窗口（包括 `five_hour`）使用 `0.90`。`stopThreshold` 只作用于 `five_hour` 窗口，见 [5 小时停止阈值](./configuration.md#five-hour-stop-threshold)。精确窗口策略优先于可见且可清除的旧版 provider 回退。桌面端和移动端的用量页面按账号编辑这些行；只统计花费的 provider 不显示额度控件。

### 为什么限额信号是注入而不是流式发送 {#why-a-rate-limit-signal-is-injected-not-streamed}

适配器通过注入的回调（`RateLimitReporter`）把 provider 的限额窗口上报给宿主，而不是发一条 `RunEvent`。后端在回合之间以及自发续跑回合期间发出 `rate_limit_event`，也就是恰好没有回合在进行的时候——把它塞进按回合的事件流，会丢掉最关键的那次观测。因此 `RunEvent` 中的 `rate_limit` 只作为 transcript 层面的通知存在（`agent-runner` 忽略它），限流器本身由注入的 reporter 提供数据。额度观测走同一条路径。

被中断的对话会连同限制它的 provider 一起保存。某个 provider 完全恢复后，Cortex 只恢复该 provider 的工作；属于其他仍受限 provider 的条目继续排队。对话在原频道恢复，之前的上下文完整保留。恢复会错开启动，避免刚开放的窗口立刻再次耗尽。

限流详情按会话列出被拦下的工作，并保留同时生效的模型窗口的标签。provider key 是隔离边界：在同一 provider key 下上报的多个账号或额度池共享一条 provider 记录，类型与标签都相同的窗口保留较晚的重置时间。定时限流需要带重置时间的观测。Claude 实时账号用量拉取会提交所有上报的窗口，而过期的 PI 缓存读数从不重放；PI 响应头观测经其推送路径到达，每次用量采集对 OpenAI Codex 与 Claude 账号的读取见[下文](#account-usage-and-banked-resets)。

策略改动只作用于未来的额度观测，不会改写已经生效的窗口。已生效的额度窗口或 outage 重试窗口会持续生效，直到其重置时间或有人放行该账号；Codex 或 Claude 额度窗口在新的账号读数显示低于阈值时也会解除。outage 重试行为使用自己的 outage 窗口，不受额度策略阈值改动影响。

限流窗口与带 provider 归属的恢复条目持久化在 `data/provider-state.json` 中。启动时 Cortex 会重新装载仍有效的计时器，并立即恢复那些 provider 窗口在停机期间已到期的条目，即使另一个 provider 仍受限。旧数据中没有 provider 的条目会等到所有生效的 provider 都解除。已有活跃对话的频道会被跳过；仅凭已过去的时长不会丢弃工作。

自动恢复默认开启。在 [`config/settings.json`](./configuration.md#configsettingsjson) 中设置 `"autoResume": false`，会丢弃已就绪的恢复条目而不是自动派发；改动无需重启守护进程即可生效。`.env` 中的旧变量 `CORTEX_AUTO_RESUME=0` 仍作为已弃用的回退被读取。

### 账号用量与储备重置 {#account-usage-and-banked-resets}

每次用量采集——内置的 provider 用量作业、打开用量页面，或点击 **刷新**——都会直接读取两个订阅账号：

- **OpenAI Codex**，以 ChatGPT 套餐登录。每个 Codex 账号用自己的登录单独读取，各有一行；具名账号的行显示为 **OpenAI Codex (<名称>)**。读数填入该账号订阅行的主窗口与次窗口。读取失败时，该行保留上次从 Codex 响应头观测到的窗口，并附上相应说明。
- **Claude**，通过 `claude login` 登录。每个 Claude 账号分别读取、各占一行；具名账号的行显示为 **Anthropic (<名称>)**。读数填入该账号订阅行的 5 小时与 7 天窗口，以及账号按单个模型计的周额度，显示为带模型名的一行，例如 **7 天（Fable）**。这个模型窗口就是 Claude Code 上报的 `seven_day_overage_included`，所以它的阈值控件就是该窗口限流所用的策略。Cortex 使用 Claude Code 保存的访问令牌；令牌过期时，先让 Claude Code 续期再读取。续期失败、使用 API key 或未登录时，该行保留上次读到的窗口；读取失败时同样保留，并附上说明。账号只向当前版本的 Claude Code 客户端提供重置，因此这些请求以本机安装的 `claude` CLI 版本标识自己。

每个用量行对应一个 provider 的一种计费方式，具名账号另有自己的行。行来自 Cortex 自己的费用记录（`data/costs.jsonl`）：近 30 天内有流量的 provider，按其流量的每种计费方式各得一行，承载这些流量的连接列在名称旁。连接的花费按量计费，除非它跑在订阅上——Claude 自己的登录，或以 OAuth 登录的 PI provider。带密钥的 PI 连接按量计费；只改 provider base URL 的连接沿用 PI 自身登录的计费方式。未指定连接的 Claude 选择，记在本次运行实际使用的连接下。按量计费的行显示今日、近 30 天和近 90 天的花费，90 天即费用记录的保留时长；订阅行只显示额度，不显示花费。

在 **设置 → 账号** 中登出某个订阅后，该账号的订阅行会从用量页面移除；按量计费的行保留。通过 Cortex 重新登录该账号，或在登出之后收到新的额度读数时，该行重新出现——在 Cortex 之外完成的登录会在下一次采集时以这种方式显示。

每次读数还会列出账号的储备重置：可用数量，以及最早一个的过期时间；账号持有多种重置时按种类分别列出（见下文）。Claude 账号用掉一次重置后，其余重置会进入冷却期；冷却期间它们仍然列出，并注明冷却结束的时间，结束前不提供重置操作。账号读数从不开启限流，但会解除该 provider 已回落到阈值以下的限流窗口，因此在其他设备上使用的重置同样会放行 Cortex 暂停的工作。

储备重置作用于整个账号、所有设备，且无法撤销。Codex 重置恢复 Codex 用量窗口，在发放约 30 天后过期。Claude 重置清空其授予项列出的窗口，对 claude.ai 及其他所有 Claude 客户端同样生效。Claude 的授予项分为作用范围不同的几种：**完整重置**清空 5 小时、7 天与模型周限额；模型重置（例如新模型发布时发放的 **Fable 重置**）只清空 5 小时限额与该模型的周限额，不动所有模型共用的 7 天限额。Cortex 按重置清空的窗口为 Claude 账号的重置分组，每种单独一行，列出数量与最早过期时间。

Cortex 从不自行使用重置。在桌面端与移动端用量页面的 Codex 与 Anthropic 卡片上，账号持有的每种重置都有自己的 **重置**，用的是这张卡片所属账号的该种重置，并先请求确认；Claude 的确认会列出该重置将清空的窗口，并在账号未达限额时显示这些窗口的当前用量。同一种重置中，Cortex 使用账号下一个提供的重置，否则使用最早过期的那一个。在聊天中，`!usage` 显示同样的数量与过期时间；`!usage <账号>` 按账号 id 或名称只显示该账号。每个持有重置的账号都有自己的按钮。只有一种重置时为 **重置 Codex** 或 **重置 Claude** 按钮，非默认登录会在产品名旁注明账号，例如 **重置 Claude (Work)**；持有多种重置的 Claude 账号每种一个按钮，例如 **完整重置（Claude）** 与 **Fable 重置（Claude）**。点击按钮会在线程中发出确认提示，重置用在按钮所指的账号上。受限账号持有重置时，Codex 或 Claude 限流通知会在 **立即恢复** 旁带上该账号的按钮，且只列出能清空受限窗口的种类：所有模型共用的 7 天限额触发的限流只提供完整重置。重置后，Cortex 清除该账号的限流、恢复它暂停的工作，并在几秒内反复读取用量，直到账号显示被清空的窗口已恢复。账号拒绝时——没有可重置的内容、重置已被使用、处于冷却期，或账号当前无法使用重置——不会消耗重置，Cortex 会说明属于哪种情况。

## 费用报告 {#cost-reporting}

费用报告因后端而异：

- **Claude Code** — 读取 CLI 在每个回合结束时报告的累计 `total_cost_usd`，记录相对上一回合的增量，以及同一结果中的 token 计数。恢复的会话从 CLI 恢复出的累计值开始，因此其历史不会被重复计费。记录写入 `$CORTEX_HOME/data/costs.jsonl`。
- **PI** — 读取会话在每条 assistant 消息上报告的用量（`input`、`output`、`cacheRead`、`cacheWrite` 与 `cost.total`），按回合汇总为一条记录，并标注实际服务的 provider 与模型。provider 未报告的 token 字段记为未知，而不是记为 0。记录同样写入 `$CORTEX_HOME/data/costs.jsonl`。

所有费用记录遵循相同的 JSONL 格式，并受 90 天滚动保留窗口约束。通过 MCP 工具进行的费用查询会汇总所有后端——`cost_query` 工具参见 [mcp.md](./mcp.md)。

## 添加新后端 {#adding-a-new-backend}

新后端在 `agent-server/src/agent-adapter/` 下的新目录中实现 `EngineAdapter` 接口。所需接口：

1. **`adapter.ts`** — 以 `open(spec)` 实现 `EngineAdapter`，返回一个 `EngineSession`。适配器无状态：池由 `SessionEngines` 持有。
2. **`EngineSession`** — 带有其 `backend`、`identity` 与 `backendSessionId`，并提供用于一个回合的 `run(prompt, opts)`，返回一个 `EngineRun`：其 `events` 是 `RunEvent` 的异步可迭代对象，其 `result` 是前台 `AgentResult`，其 settled 结果合并任何续跑，并带有 `cancel()`；另有 `steer()`、`respondToDialog()`、`ingestExternal()`、`compact()`、`close()` 和 `kill()`。
3. **事件翻译** — 把后端的原生事件格式转换为 `NormalizedEvent` / `RunEvent` 成员（对 Claude 而言是 `event-parser.ts` 与 `event-translator.ts`）。
4. **注册** — 把适配器加入 `domain/runs/adapters.ts` 中的装配，并在 `domain/runs/engines.ts` 的 `SessionEngines.acquire` 中加一个分支；把能力加入 `capabilities.ts`；把后端标签加入 `core/types/agent-types.ts` 中的 `Backend` 类型联合。承载子智能体的后端还需要在 `domain/agents/subagent/runner.ts` 中加一个分支。

共享部分位于适配器旁边：`agent-adapter/normalize/` 中的标准化事件类型、提示构建与工具结果图片处理，`agent-adapter/run-events.ts` 中的 `RunEvent` 队列，以及 `core/tool-names.ts` 中的工具名翻译。
