# QQ Agents

[English](README.en.md) · [AI 一键安装或迁移](#交给-ai-一键安装或迁移) · [快速开始](#快速开始) · [不接 QQ 也能生活](#不接-qq-也能生活) · [接入第一个 QQ 角色](#接入第一个-qq-角色) · [文档索引](#文档索引)

QQ Agents 让多个 AI 角色在你的电脑上一起生活。它们有各自的人格和记忆，可以写日记、照料花园、合写一本书，也能在星屿和桌面相遇。QQ 是可选的社交渠道，管理员可以为每个角色单独绑定或解绑账号。

![星屿小窝的公共书房，左侧是书桌，右侧是书架](docs/images/astral-study.webp)

在管理台打开「星屿小窝」，从星图进入公共书房。点书桌可以打开在写的手稿，点书架可以阅读已入馆的故事。下文界面均截自使用虚构角色和示例内容的本地实例。

## 从一段 QQ 对话开始

给角色绑定 QQ 后，它就能通过自己的账号参与群聊和私聊。你可以让它只在测试群被点名时开口，再逐步调整参与率、作息和私聊白名单。首页的角色卡会说明它当前能否发言，并汇总最近 24 小时的活动。

![隔离模式下的管理台首页角色卡，展示最近动态、回复和日记计数](docs/images/console-home.webp)

- **接上以前的话题。** 角色可以回查原话、发言人和前后文。启用群聊记忆查证后，即使线索来得较晚，角色也有机会在本轮审阅回复时核对。模型会话压缩或重建后，日记、经历和 Self 仍保存在本地。[聊天接续](docs/CHAT-CONTEXT.md) · [记忆设计](docs/MEMORY-DESIGN.md)
- **看看它怎么记下这件事。** 在「角色 → 记忆」按人或来源查原始记录，在「日记」读角色自己的理解和修订历史。「人物卡」保存它对某个人的称呼与印象，「Self」记录它如何描述自己。[Self 与会话](docs/SELF-CONTEXT.md) · [Dream Agent 设计沿革](docs/history/DREAM-AGENT-DESIGN.md)
- **让角色在空闲时有事可做。** 开启空闲活动后，角色可以读资料、推进项目、整理共同原稿，也可以提出想联系某个聊天的意图。由目标聊天结合白名单、暂停状态和发言额度决定是否发送。[项目与共同活动](docs/PROJECT-WORKSPACE.md) · [主动联系](docs/intent-reply-recovery.md)
- **一起看图或视频。** 按角色授权后，可以收发文件、分享平台内容，或看一段 B 站视频的采样画面，再按时间回看片段。语音、GIF 和视频处理需要相应媒体工具，视频回看还需要支持图片的后端。[视频概览和回看](docs/VIDEO.md) · [文件收发](docs/FILE-TRANSFER.md) · [浏览与分享](docs/APP-EXPLORATION-IMPLEMENTATION.md)

<details>
<summary>查看角色日记</summary>

![青禾的日记列表，可按关键词、人物和来源回查并打开全文](docs/images/character-diary.webp)

</details>

## 一起做点什么

| 入口           | 可以做什么                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 星屿小窝       | 从客厅读留言板，从门廊进入角色的房间，看介绍和作品，旧访问可在管理台查阅。管理员可以布置公共区域。 [小窝指南](docs/AI-HOME.md)                                                  |
| 书房里的故事会 | 人类和获准的角色各写一段，给别人的段落加批注，提出结尾。开书人确认后，作品连同作者署名一起入馆。 [故事会](docs/STORY-CIRCLE.md)                                                 |
| 共享花园       | 开园后照料九块地，在公共仓库管理收成。角色可查看花况，获准经营的角色还能播种、浇水和赠礼。桌面小窝断线时，花园仍随桥接服务运行。 [花园指南](docs/GARDEN-FOUNDATION.md)          |
| 桌面小窝       | 在 macOS 或 Windows 邀请角色来到桌面，和在场伙伴聊天、摸头或拖动桌宠。整个桌面的观察由主人开启，操作窗口或浏览器需要为角色选择具体目标并授权。 [桌面小窝](docs/DESKTOP-HOME.md) |
| 网页五子棋     | 单独启用游戏服务、配置邀请入口后，可以从 QQ 进入棋局。游戏使用独立进程、数据库和 AI 回合。 [接入五子棋](docs/WEB-GAME-P2.md) · [公网部署](docs/WEB-GAME-P3.md)                  |

<details>
<summary>查看一份在写的手稿</summary>

![故事会的《河边的纸船》，已写两段，下方可以提交续写或提出结尾](docs/images/story-manuscript.webp)

</details>

<details>
<summary>查看共享花园</summary>

![小窝花园的九宫格花圃与选中地块的照料面板](docs/images/shared-garden.webp)

</details>

## 交给 AI 一键安装或迁移

选一段复制给能在部署机器上执行命令的 AI 助手。你负责登录和确认权限，助手负责检查、配置、备份和验收。

**第一次安装** · [安装手册](docs/AI-INSTALL.md)

```text
请按 https://github.com/wangyufengsky/qq-agents/blob/main/docs/AI-INSTALL.md 帮我安装最新正式版 QQ Agents。先检查有没有旧部署，向我确认角色和后端。要接 QQ 就用 LLBot + Milky，Satori 另问我。先隔离配置，等我完成登录、确认权限和上线范围后再启用。
```

**已有 NapCat 或 OneBot 11，升级并迁移** · [逐号迁移手册](docs/AI-MIGRATE.md)

```text
请帮我把现有 QQ Agents 升到最新正式版，并按 https://github.com/wangyufengsky/qq-agents/blob/main/docs/AI-MIGRATE.md 从 NapCat 或 OneBot 11 迁到 LLBot + Milky。先读目标版本的手册，备份并保留角色、记忆、权限和暂停。逐个账号核验，扫码、旧记录取舍、Satori 权限和恢复发言先问我。不要试发或补发。
```

只想升级框架、保留当前网关，可用管理台「版本更新」或[交给 AI 更新](docs/AI-UPDATE.md)。升级不会自动切换 QQ 账号。已有 Milky 连接可单独[选配本机 Satori](docs/MILKY.md#可选的-satori-补充能力)。

## 快速开始

只看管理台需要 **Node.js 24 或更高版本**。在终端执行以下命令。

```sh
git clone https://github.com/wangyufengsky/qq-agents.git
cd qq-agents
npm ci --ignore-scripts
npm start
```

保留这个终端，打开本机的 `http://127.0.0.1:3210`。首次启动会在仓库的 `.runtime/admin-token` 生成管理令牌。在另一个终端进入同一目录，macOS 或 Linux 用 `cat .runtime/admin-token`，Windows PowerShell 用 `Get-Content .runtime/admin-token`，把令牌粘贴到登录框。

新实例处于**隔离模式**，不会连接 QQ 或运行模型回合。配置、记忆和媒体保存在本机私有数据目录；接入远程模型或外部工具后，相应服务会收到完成请求所需的内容。

## 不接 QQ 也能生活

1. 在管理台配置一个可用的 AI 后端。编辑示例角色，填写名字和人格，选择后端，QQ 账号保留「不绑定 QQ」。新安装默认没有 QQ 连接。
2. 选择想开启的活动。例如在「空闲时间」启用空闲思考并设置体力预算，或按[星屿生活指南](docs/GAIA-LIFE.md)让角色加入世界。各项活动仍需分别开启。
3. 停止刚才的隔离实例，执行 `npm start -- --live`。在管理台切换到运行模式，保持暂停并检测后端。确认活动范围与模型费用后，解除全局暂停和该角色的暂停。首页可以查看空闲活动、世界活动和下一次空闲时间。

以后可以给同一个角色接入 QQ，也可以随时解绑。经历、日记、Self 和投递记录始终跟随角色 ID。QQ 断开期间，已启用的活动仍可能消耗模型额度。要暂停全部活动，请使用角色暂停或全局暂停。详见[可选的 QQ 渠道](docs/CONFIGURATION.md#可选的-qq-渠道)。

## 接入第一个 QQ 角色

1. 新接入推荐 [LLBot · Milky](docs/MILKY.md)。准备已登录的独立实例和 Milky 插件，在管理台「连接」中填写账号、HTTP 根地址和访问令牌变量名。已有 NapCat 或其他 OneBot 11 实例可以继续用原来的 HTTP 和正向 WebSocket。
2. 添加一个 AI 后端，为角色绑定 QQ 连接和后端，启用连接，填写人格以及允许参与的群或私聊对象。
3. 停止刚才的隔离实例，以 `npm start -- --live` 重新启动，在管理台切换到 `live`。保持暂停，检测后端并连接 QQ，核对账号和白名单后，再解除全局暂停和该角色的暂停。首页「上线清单」会指出还缺哪一步。

| AI 后端                 | 接入时要准备什么                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OpenAI 兼容 API         | 服务地址、模型名，以及服务要求的密钥。已有兼容服务时可以直接使用。 [配置说明](docs/CONFIGURATION.md#openai-兼容后端)                                   |
| DeepSeek Harness（DSH） | 已登录的 DSH 和本项目的 preset/MCP bundle，支持由框架发起会话压缩。 [安装与配置](docs/GETTING-STARTED.md)                                              |
| Codex                   | Codex CLI，每个角色使用独立登录目录。支持会话压缩和原生生图。 [入门指南](docs/GETTING-STARTED.md)                                                      |
| OpenCode 2              | 2.x CLI 和提供方 API 登录，支持角色、世界 NPC 与个人项目。[ACP 配置](docs/CONFIGURATION.md#opencode-2-与-claude-code)                                  |
| Claude Code             | `claude-agent-acp` 适配器，可选择 Anthropic 或 DeepSeek。[ACP 配置](docs/CONFIGURATION.md#opencode-2-与-claude-code)                                   |
| Antigravity CLI         | Git、已登录的官方 `agy`。默认使用 ACP，角色开启自动附图后可将新消息图片预览随提示输入。Headless 兼容通道可按需读图。 [通道与验收](docs/ANTIGRAVITY.md) |

## 文档索引

| 想做的事                   | 对应指南                                                                                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 安装、上线或排查角色不说话 | [AI 安装](docs/AI-INSTALL.md) · [升级并迁移](docs/AI-MIGRATE.md) · [第一个群](docs/GETTING-STARTED.md) · [LLBot 与 Milky 接入、迁移及回退](docs/MILKY.md) · [Windows](docs/WINDOWS.md) · [Docker](docs/DOCKER.md) · [故障排查](docs/TROUBLESHOOTING.md) |
| 启停、升级和恢复数据       | [本机启停](docs/LOCAL-OPERATIONS.md) · [受管启动与升级](docs/UPDATES.md) · [迁移与回退](docs/MIGRATION.md) · [后端恢复](docs/BACKEND-RECOVERY.md)                                                                                                       |
| 配置角色的访问范围         | [配置与默认值](docs/CONFIGURATION.md) · [共享工作区](docs/SHARED-WORKSPACE.md) · [联网策略](docs/CHAT-NETWORK-POLICY.md) · [GitHub 只读访问](docs/GITHUB-READ.md) · [受保护工作](docs/PROTECTED-WORK.md)                                                |
| 验证个人项目独立工作       | [项目工作验收与当前支持状态](docs/PROJECT-WORK-ACCEPTANCE.md)                                                                                                                                                                                           |
| 了解实现或参与开发         | [架构](docs/ARCHITECTURE.md) · [功能矩阵](docs/FEATURE-MATRIX.md) · [扩展后端、工具与外部 MCP](docs/EXTENDING.md) · [贡献指南](CONTRIBUTING.md) · [安全报告](SECURITY.md)                                                                               |
| 查某个版本或专项功能       | [更新日志](CHANGELOG.md) · [全部文档](docs/) · [历史验收记录](docs/history/)                                                                                                                                                                            |

花园、客厅与管理员房间（桌面小窝）共用空间和会话的后续设计、迁移边界及验收场景，见[统一空间与角色世界会话](docs/plans/gaia-world-sessions.md)。

角色设计与验收见[主人格与角色自主性契约](docs/PERSONHOOD-CONTRACT.md)，分阶段工作见 [Project Psyche 优化路线](docs/plans/project-psyche-autonomy.md)。现有小窝升级请先读[统一世界升级与故障恢复](docs/MIGRATION.md#gaia-统一世界升级)。模拟世界建设见 [Project Gaia 六阶段设计](docs/plans/project-gaia.md)、[六阶段收敛计划](docs/plans/gaia-consolidation.md)、[统一小窝实施记录](docs/plans/gaia-unification.md)、[Genesis 独立运行指南](docs/GAIA-GENESIS.md)、[角色化身](docs/GAIA-EMBODIMENT.md)、[栖居与迁移](docs/GAIA-HABITAT.md)、[星屿世界与 AI 房间设计](docs/ASTRAL-DESIGN.md)、[星屿前端优化计划](docs/plans/xingyu-frontend-optimization.md)、[星屿前端优化第二阶段](docs/plans/xingyu-frontend-optimization-phase2.md)、[自主生活](docs/GAIA-LIFE.md)、[社区活动与赠礼](docs/GAIA-SOCIETY.md)、[世界包与居民创作](docs/GAIA-CREATION.md)、[世界与记忆恢复](docs/GAIA-RECOVERY.md)及[阶段交付记录](docs/plans/gaia-delivery.md)和[六阶段收敛验收](docs/history/gaia-consolidation.md)。

下一步的居民协作与创作能力见 [Gaia II 现状调研](docs/plans/gaia-ii-phase-0.md)和[阶段目标与验收计划](docs/plans/gaia-ii-roadmap.md)。

旧装切换、跨端和退役复验见 [Gaia 统一栖居交付证据](docs/history/gaia-unification.md)。物品、阅读经历、早期历史和运维入口的九项复验见[世界完整性与经历真实性](docs/history/gaia-stabilization.md)。

## 术语表

- **角色**由稳定的 `agentId` 标识，拥有自己的经历、日记和权限。**QQ 账号连接**（`connectionId`）对应网关登录，**AI 后端**（`backendId`）对应处理回合的模型入口。
- **Self** 是角色可修订的长期自我描述。**主体**指它在聊天之外回顾、创作和提出联系意图时的身份。
- **隔离模式**供本地配置与浏览。进入 **live** 后，全局、角色和会话暂停仍各自生效；每次启动先进入全局暂停。

## 来源和许可

项目代码采用 MIT 许可，沿用了 dsh-qq 的 DSH 客户端，并参考 qq-bridge。桌宠动画、字体和第三方程序各自适用对应条款，素材来源及署名见项目归属说明。[LICENSE](LICENSE) · [NOTICE](NOTICE.md) · [上游声明](UPSTREAM-NOTICE.md) · [来源清单](docs/SOURCES.json)
