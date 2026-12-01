# 真实后端的本地验收

Antigravity CLI 使用独立的 `scripts/antigravity-acceptance.mjs`，验收会话续接、跨聊天隔离、取消及恢复；`scripts/antigravity-chat-acceptance.mjs` 通过完整 Runtime 和默认工具配置检查真实参数调用、容量管理、三轮续接及首次模拟回复耗时；添加 `--extended` 验证静态图、单帧 GIF、GIF 多帧、缺图拒绝描述及容量退休后的来源和图片回查。运行方式见 [Antigravity 指南](ANTIGRAVITY.md#隔离验收)。`scripts/antigravity-memory-acceptance.mjs` 单独验收群聊到私聊的记忆检索、分页及错误来源参数恢复。下文的 DSH/Codex 验收脚本保持原有用途。

`npm run verify` 不调用模型，不使用真实 QQ。`scripts/local-acceptance.mjs` 是需要显式选择的真实后端验收工具，会消耗所选模型的额度。所有 QQ 写请求都由脚本内的回环 HTTP/WS 网关记录，不能投递到真实 QQ。

## 梦境后端协议验收

在独立 worktree 安装依赖后，运行 `node --test --test-timeout=120000 test/dream-backends.test.mjs`。测试使用正式适配器，分别连接本机的 DSH HTTP/WebSocket 与桥接 MCP、Codex App Server 标准输入输出、OpenAI-compatible Chat Completions HTTP、Antigravity headless stream-json 与桥接 MCP。每种后端分别执行认知梦和幻想梦，每种模式各有一次成功和一次失败。

检查每轮新建的模型会话或请求链、工具目录、提交结果，以及认知、幻想故事和检查点的最终状态。数据、模型回复及远端协议端点均由测试夹具提供。真实模型的认知归纳或文学创作质量、部署账号连接情况须在对应部署另行验证。

## Cognitive Lab

运行 `node --test test/cognitive-lab.test.mjs` 检查九个合成场景实际写入的认知版本、分数与内容、召回和清理结果。运行 `node scripts/cognitive-lab.mjs` 输出各项测量值。给它传入另一份已安装依赖的项目工作树路径，即可用同一组合成输入比较两个版本。每次运行临时创建角色、数据库和模拟网关。实验中的“同源二十轮”会提交二十次独立的梦境回合。

下表记录以合并 #430 时的运行代码为基线、用同一夹具得到的 SQLite 和召回结果。涉及数值的场景初始置信度均为 0.4。

| 合成场景                                      | #430 基线                            | 加固后                  |
| --------------------------------------------- | ------------------------------------ | ----------------------- |
| 同一原话转述二十轮                            | 最高 0.4，版本 1                     | 最高 0.4，版本 1        |
| UPDATE 用同一原话收窄范围，同时请求置信度 1.0 | 正文收窄，1.0                        | 正文收窄，0.4           |
| 五篇无出处日记反复印证                        | 0.9，版本 6                          | 0.4，版本 1             |
| 角色读到推断、发送、写日记、再强化            | 0.5                                  | 0.4                     |
| 用户说自己从红茶改为更喜欢咖啡                | 更新为咖啡，0.6，版本 2              | 更新为咖啡，0.6，版本 2 |
| 两角色经模拟网关互相转述三轮                  | 两方均为 0.7                         | 两方均为 0.4            |
| 把幻想梦引用为真实经历                        | 梦可读且标为虚构，事实写入被拒       | 同基线                  |
| 召回后撤回并删除原始消息                      | 撤回后拒读，删除后标记争议、正文清空 | 同基线                  |
| 另一天读书仍然愉快，写下新体验                | 0.5                                  | 0.5                     |

真实模型质量实验单独运行。准备专用 Codex 验收登录文件，按需选择模型。在基线和候选代码上用相同模型各运行一次以下命令，分别将 `--root` 指向相应工作树。每次只有最后一次深睡调用真实模型。输入包括原话、二十次转述、说话人的后续澄清，以及预置的过度泛化判断。终端展示最终正文、置信度、修订理由和是否引用澄清。人工检查是否把“当天赶稿”限定到当天、是否保留“平时欢迎联系”、是否把转述错当成多条独立证据。单次模型表现有随机性。

```sh
node scripts/cognitive-lab-quality.mjs --allow-real-models --model MODEL --codex-auth /path/to/test/auth.json --root /path/to/checkout
```

### 真实模型对照记录

基线运行代码为 `73e3b7c`，加固候选的运行代码对应 `329239a`。随后修改的跨午夜快照复核另有确定性回归。相同的合成材料通过 Codex 正式适配器交给 `gpt-6.2-astra`。两次分别使用独立会话，起点都是“对方平时不希望被主动联系”，初始置信度 0.6。

| 运行代码     | 模型实际提交并写入的结果                                                      | 对依据的处理                                               |
| ------------ | ----------------------------------------------------------------------------- | ---------------------------------------------------------- |
| #430 基线    | 更新为“对方平时欢迎我主动邀请其一起讨论；上次说忙只指赶稿那天。”版本 2，0.6   | 引用了澄清，指出多篇日记复述同一次表态。                   |
| 三阶段加固后 | 更新为“对方平时欢迎我主动邀其一起讨论；上次说忙，仅指当天在赶稿。”版本 2，0.6 | 引用了澄清，指出重复转述不能独立佐证，还将邀请限定为讨论。 |

两次都修正了把一天的忙碌推断为长期偏好的错误，都保留了讨论邀请的适用范围。单组样本未观察到三项预设判据的得分差异。前表中的分数变化来自对固定操作的数据库测量。其他模型和后端的真实推理质量尚待单独实验。

## 桌宠跨平台验收

在 macOS 和已登录的 Windows 桌面分别使用独立数据目录、一个测试角色和合成窗口。记录精确提交、Electron 版本、显示器缩放和后端。用临时窗口验证以下步骤。

1. 邀请角色到访，发「去小门旁边」，核对浮窗动作、完成回执和实际坐标。移动时拖动角色，确认拖动排在当前动作之后，角色收到实际起终位置。另点一次「停止动作」确认主动停止，点「回到座位」核对最近拖动保存的位置。
2. 将角色和门分别拖到另一屏及工作区边缘。调整缩放、工作区或拔除外接显示器，确认浮窗仍可用，旧动作未重放。验证透明区域穿透和键盘焦点，以及减少动态效果、隐藏、锁屏后的表现。
3. 先关闭全桌面观察，确认调用明确返回未授权。再开启开关，通过主人消息和自主唤醒分别取图，核对每个显示器的位置、取图回执和同一桌面 Session。角色看后可以自由回复和行动。清除勾选，确认未交付的取图取消。
4. 分别授权一个合成窗口和一个独立网页标签。确认两种授权各自可连续使用、可独立撤销。只重开桌面客户端，确认原先已授权且保持打开的窗口仍可操作。关闭并重开合成窗口，核对它需要重新选择。
5. 读取空间快照，尝试同屏角落、角色附近和受限坐标。设置禁停区后检查不可达提示，再移除禁停区。拖动或调整布局后验证旧快照失效。暂时中断隔离客户端的桥接连接，确认旧动作不重放、未收到回执时界面保留未确认状态。

原生 Windows 取图与拖动可使用 CI 工作流内的 [桌面探针](../test/desktop-home-windows-coverage.browser.mjs)。全桌面授权、合成双屏和会话复用可运行 `node --test test/desktop-screen.test.mjs test/desktop-unified-session.test.mjs`。在实机报告中区分合成数据、原生 OS、真实模型和生产部署的验收证据。

## 准备独立环境

- Node.js 24、FFprobe、FFmpeg，以及已安装的 DSH 与 Codex CLI。
- 专用 DSH_HOME、profile、会话目录与登录；将本项目生成的 `qq-unified` bundle 安装到该 profile，桥接地址为 `http://127.0.0.1:3212`，DSH 监听 `127.0.0.1:3213`。
- Codex 只使用验收数据目录下 `codex/acceptance-codex/home` 的专用登录。不要指向日常 Codex home，不共享会话目录。
- 确认 3212–3216 端口可用，现有角色保持暂停。脚本不会寻找、修改或启动现有角色，也不会读取旧角色的配置或凭据。

默认数据目录是 `work/live-acceptance/bridge`。现有目录的角色标识必须属于本验收环境；脚本取得 `process.lock` 后才运行。异常退出留下锁时先检查 PID，不自动删除活跃进程的锁。

```sh
node scripts/dsh-bundle.mjs --data work/live-acceptance/bridge --out work/unified-test-bundle --url http://127.0.0.1:3212
# 按 DSH 支持的 bundle/profile 流程启用上述包，并完成专用登录。
DSH_HOME=/path/to/independent-dsh-home npm run acceptance:live -- --allow-real-models --run-all
```

bundle 的 `--data` 和验收脚本的 `--data` 必须指向同一个独立目录。脚本启动时生成该目录的私有 relay 凭据。已有测试 bundle 若缺少凭据文件路径，先重新生成并重启专用 DSH Host，再调用工具。

当前验收配置使用 `deepseek-account/deepseek-flash/high` 与 `gpt-6-astra/high`。执行前通过实际模型目录核对可用性；不同部署请在脚本的验收配置中明确选择自己的模型。

## 用例与结果

`--case files` 验证公开 URL 下载、合成 QQ 文件附件下载、文本文件创建和两次附件发送，分别在 DSH/Codex 执行。用例只开启隔离角色的文件权限；上传终止于本机网关，并比对 SHA-256、字节数、发送对象及无额外确认。下载对象为公开 GitHub 文本，不采集真实 QQ 文件。详见 [文件收发说明](FILE-TRANSFER.md)。

两后端逐项运行：实际 WebSocket 入站与工具发送、语音读取/音量转换/发送及解码回读、嵌套转发展开与发送、按人物检索仍能读取群场景并结合日记自主发言、等待后有限睡眠与再次唤醒、真实时钟主动参与、AI 任务创建/查询/修改/删除、真实分钟边界的一次性 AI 定时任务及不重复执行、等待中暂停后无迟到发送。

```sh
DSH_HOME=/path/to/independent-dsh-home npm run acceptance:live -- --allow-real-models --run-all --agent acceptance-dsh --case wait-sleep,proactive
```

`--case memory-scene` 专门验证：只按甲的关键词和身份搜索，仍能读到乙的改期及对甲的引用、丙的回应，正确说出群名/三位发言者/最终时间，再读取个人日记并向当前主人私聊发送，且没有发言授权申请。所有内容是合成测试资料，发送只到本机网关。

每项通过条件核对网关实际收到的发送请求和工具完成状态。定时任务还核对 SQLite 的终态记录；取消用例要求发送数为零。`acceptance-results.json` 保存脱离消息正文的结果与工具状态，失败退出码为 1。

省略 `--run-all` 可保留控制台进行浏览器验证。管理台在 3212，令牌从数据目录 `admin-token` 读取，不能放进 URL。3216 控制接口使用同一令牌的 `x-admin-token` 请求头，`POST /case` 接受 `agentId` 与 `test`。每次只跑一项；用例结束时角色和全局均暂停。

## 经授权的真实 QQ 输入

`--inputs /path/to/private-fixture.json` 可装载经用户授权、保存在本机的输入样本：

- `voiceSegments`：真实消息中的 record 段；`record`：同一已观察文件经真实 `get_record` 返回的结果。用例 `received-voice` 使用这些输入，实际走工具、音频校验、FFmpeg 和真实模型。
- `forwardSegments`：真实消息中的 forward 段；`forwardResources`：只读获取的根及嵌套资源，按 resource ID 索引；内嵌子资源保留原始 content，不能人为补成可远程获取的资源。`forwardDepth` 记录实际观察到的深度（至少为 1）。用例 `received-forward` 验证内外层测试文字与转发工具。

采集前明确发送者、私聊对象和测试标记；只采集用户新建的测试内容。此脚本不会主动连接生产 QQ 网关采集，也不会把真实 QQ 发件人或收件人绑定到出站连接。样本可能含私人标识、音频或附件地址，必须留在忽略的私有工作目录，不能提交 Git。

浏览器选择文件、提交导入、列表成功提示和本机试听需要单独通过实际 UI 验证。原生音频输入或转录能力取决于后端；成功处理/转发音频不代表模型已理解语音内容。

## 0.4.0 可选验收

新增工具后必须在**独立测试 profile**刷新由 `dsh-bundle.mjs` 生成的 guard 白名单，并重启自己的测试 Host；只更新源码不足以让已有 bundle 暴露新工具。不要修改日常桌面 profile 或生产 QQ preset。

- `--case memory-quality`：复杂合成场景，严格校验六类结论及证据 UUID，保存结构化结果与需要人工阅读的解释。检查原始错误，不将主判断通过视作每次工具参数都正确。
- `--tool-config PRIVATE_JSON --case external-search`：JSON 是 `toolServers` 数组，需明确配置并允许真实 Exa 工具；脚本交给两个后端发现实际 schema。消耗外部服务额度。
- `--case external-image`：测试配置需提供 `artifact` 服务器，其真实目录必须包含 `read_image_artifact`。它用于读取一张已有的真实生成图片，不应伪装为生成服务。断言接收图片 SHA-256 与登记 ID 相同。该私有验收适配器不是项目内置工具。
- `--case tts`：本机需已安装 Tingting 音色；使用实际 macOS `say`。系统语音组件受限时可能返回空音频，FFprobe 会拒绝。不得用合成蜂鸣替代后声称语音生成通过；Windows/Linux 明确不支持此本机提供者。
- `--case group-scope`：只创建合成群活动和有向链接，由模型实际汇总并发 at 段至本机网关。不是实际 @ 群友。

```sh
npm run memory:benchmark -- --synthetic --count 200000 --out work/new-benchmark
npm run memory:backup -- --source /path/to/instance/memory.sqlite --destination /path/to/new-backup.sqlite
```

基准要求新数据库，默认 20 万条，上限 200 万条；耗时和磁盘占用随规模增加。仅使用合成记录。备份目标必须不存在；同一命令可以从备份恢复到新路径，不能覆盖运行中数据。备份命令直接只读打开源 SQLite，不触发 schema 升级。

## Self / 上下文 / 主体意图

独立环境可选择 `--case self-context` 跑五回合候选、主体采纳、目标发言、取消、原生压缩及重建回忆；`--case subject-cost` 每后端严格四次无新事项检查，对比复用两次和各自新建两次；`--case intent-receipt` 验证最终目标发送、outbox 与联系预算/冷却。它们均只向脚本创建的本机网关写入，必须 `--allow-real-models`，保留实际输出供人工阅读。self-context 使用全新合成数据目录，复用旧数据可能使模型合理地继续观察候选而不再次采纳。生成的 DSH preset 需包含同一隔离服务域的 compaction provider 与 compact 命令。结果解释、失败及限制见 [本轮报告](history/QUALITY-SELF-CONTEXT.md)。

## 消息图片直接输入

```sh
node scripts/message-image-acceptance.mjs --allow-real-models --backend-config /path/to/private-backend.json
# Codex 需要独立测试登录；仅将已授权登录文件复制到脚本新建的专用测试 home
node scripts/message-image-acceptance.mjs --allow-real-models --backend-config /path/to/private-codex-backend.json --codex-auth /path/to/authorized/auth.json
```

私有 JSON 是一个后端配置对象；分别提供 DSH、Codex 和 `cliProtocol: "acp"` 的 Antigravity 配置。脚本仅创建隔离工作区和全新原生测试会话，不读取 QQ 数据，不连接 QQ 传输。DSH 使用已安装的受限 `qq-unified` preset，不提供桥接能力凭据且禁止工具调用；不会修改宿主 preset 或既有聊天会话。Codex/ACP 仅提供记录合成答案的 `probe_answer` 工具，不开放读图、文件或外部动作。

每个后端运行三轮：两轮分别输入两张新生成的随机四色图，检查图序和格子颜色；第三轮不附图，必须报告空结果，不能沿用旧图。图片经实际预览编码器生成，答案不写入提示或文件名。记录零读图工具调用与原生会话续接；DSH 检查该隔离会话的文字答案，Codex/ACP 检查答案工具参数。证据保存在脚本输出的私有临时目录；部署验收应复制到持久私有目录，不提交登录、会话或原始后端记录。

此验收证明所选版本、模型与合成负载下的直接视觉输入，不代表真实 QQ 上游下载、复杂文字或所有动图已通过。完整 Runtime 的权限、超时、去重、多图和 GIF 边界由 `test/message-images.test.mjs` 覆盖。
