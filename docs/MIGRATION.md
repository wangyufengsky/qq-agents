# 迁移、部署与回退

已有 QQ Agents 实例升级到统一世界时，先按下节只读盘点，约定维护窗口后再停写。来自其他桥接程序的聊天档案迁入步骤见后文“记忆预检与导入”。

在同一安装内把单个 QQ 连接从 OneBot 11 切换到 LLBot，按 [Milky 迁移与回退](MILKY.md#迁移已有连接)执行。可[交给 AI 逐只迁移](AI-MIGRATE.md)。预检用 `--milky` 指定单连接文件或用 `--target-config` 对照完整目标配置，按独立编号空间确认新的空白输入起点。保留原范围进度，回退该账号时无需恢复整库。

## Gaia 统一世界升级

早于留言遇见表的安装按当时的正式升级规则迁入作者、回复关系、已阅提及和已读水位。保留原来可解释的关系、撤回状态和角色 ID，旧记录没有确认交付的正文范围或代际时继续保留未知。已有遇见表的安装原样对账，包括历史空缺和原序号。迁移核对每个角色到具体留言的来源关系。

已有安装先用目标代码盘点。输出 `new` 或 `configured` 表示没有待迁入的数据库，新版可按原数据目录首次启动。输出 `legacy` 表示只有旧主库，`paired` 表示还要带上已有 Gaia 世界。即使原先关闭 Gaia，已有世界内的资产仍要迁入。公共布局在迁移中断或回退中的安装由工具检查两侧标记并确定最后的写入方。

盘点已开放的安装返回 `active` 和活动世界标识；发布中断返回 `interrupted`，管理员可继续下方的发布与开放步骤。若主库缺失但仍有持久化世界、SQLite 边车或居民媒体等使用痕迹，启动和盘点均报告 `GAIA_MEMORY_DATABASE_MISSING`。保全目录，从同一切点找回 `memory.sqlite` 及其已提交的 WAL，并在独立副本核对。只放入预设素材的配置目录仍可首次启动。

以下命令从目标代码目录运行。将三个环境变量设为私有绝对路径。数据目录指现有部署根目录。快照和候选使用两个尚未创建的目录，父目录须存在；候选和部署数据放在同一文件系统，以便原子发布。旧服务使用外置配置时，在 `inventory`、`snapshot` 和 `publish` 末尾均加相同的 `--config "$GAIA_CONFIG_FILE"`。

```sh
node scripts/gaia-unification.mjs inventory --data "$GAIA_DATA_ROOT"
```

### 取得停写切点

按[更新手册](AI-UPDATE.md)记录代码版本、居民身份代际、模型会话、暂停、额度和未确认投递。保留旧发布、部署元数据、登录资料和私有配置的独立恢复副本。排空回合后正常停止 QQ Agents 和任何指向同一世界的独立运行器，确认启动器不会重新拉起旧进程。快照期间工具持有进程锁和数据库写锁，读取 WAL 已提交内容，逐文件核验有效配置、部署记录、图片、语音和本地文件。向其他设备转移证据时应把整个切点保存在私有位置。

```sh
set -e
node scripts/gaia-unification.mjs snapshot --data "$GAIA_DATA_ROOT" --destination "$GAIA_CUT_DIR"
node scripts/gaia-unification.mjs verify --snapshot "$GAIA_CUT_DIR"
node scripts/gaia-unification.mjs stage --snapshot "$GAIA_CUT_DIR" --destination "$GAIA_CANDIDATE_DIR"
node scripts/gaia-unification.mjs migrate --snapshot "$GAIA_CUT_DIR" --destination "$GAIA_CANDIDATE_DIR"
node scripts/gaia-unification.mjs reconcile --snapshot "$GAIA_CUT_DIR" --destination "$GAIA_CANDIDATE_DIR"
node scripts/gaia-unification.mjs retire --snapshot "$GAIA_CUT_DIR" --destination "$GAIA_CANDIDATE_DIR"
```

`migrate` 按领域在候选世界内逐批提交，原请求回执、活动、预算和 Life 水位一并迁入。检查候选的 `reconciliation.json`，其中分别记录生态、财产、活动、房间、布局、故事、布告、历史和资源的对账结果。工具核对逐条内容，并从原切点重建参考世界校验完整候选。快照保留停写时的原配置字节，包括通过 `--config` 指定的外置配置。候选按运行时同一套持久化策略校验整份配置，提前转换旧 Gaia 开关和等时段，保留有效参与、权限、额度和其他显式设置。旧开关关闭时居民名单为空且自主生活关闭。已是有效新格式且无需时段修复的配置按原字节保留。记录中的 `worldId`、`installationId`、`cutId` 要与本次停写切点一致。

`retire` 仅在候选中移除已迁出的旧世界表。保存其 `retirement.json`、原快照和源安装。中断导入或退役后用原快照、原候选重试同一子命令。若资源缺件、身份冲突或对账失败，先定位源对象并保全原件。源数据发生变更后，重新取得切点并使用新的候选目录。缺少的未确认发送附件需找回原件，已明确删除的本地文件按原删除标记迁移。

### 发布、探活与开放

正式部署操作使用维护者批准的停机与切换窗口。先用同一程序在隔离副本完成演练。在确认源安装仍是停写时的内容、候选已经退役后执行发布。发布后普通桥接仍受启动屏障保护，`probe` 只读检查完整的候选配置、世界标识、逻辑时钟和外键。发布和开放还会分别核对候选政策字节与所选快照推导的结果，改写候选配置会阻止这些操作。检查结果吻合后单独执行 `open`。

```sh
set -e
node scripts/gaia-unification.mjs publish --data "$GAIA_DATA_ROOT" --snapshot "$GAIA_CUT_DIR" --destination "$GAIA_CANDIDATE_DIR"
node scripts/gaia-unification.mjs probe --data "$GAIA_DATA_ROOT"
node scripts/gaia-unification.mjs open --data "$GAIA_DATA_ROOT" --snapshot "$GAIA_CUT_DIR"
node scripts/gaia-unification.mjs runtime-probe --data "$GAIA_DATA_ROOT"
```

启动器继续使用原部署根目录。该根目录的 `unification-current.json` 选择 `world-generations/<cutId>` 下的一对数据库、策略和资源。用已核实的本机启动方式启动合并版本，保留原角色和会话暂停。检查实际进程版本、各角色连接、会话及未确认投递，再从 Web 和桌面核对同一件已有物品、同一处布局和一条历史引用。服务稳定后可将旧库和旧资源作为冷备另行保管。离线管理命令使用原部署控制根。配对迁移在源世界目录保留退役标记；外置配置所在的旧世界目录只用于冷备。保留运行根目录中的代次指针、启动凭据与部署记录。

### 恢复边界

- 快照、导入和对账阶段发生故障，源安装仍保存原生活状态。依原停机流程恢复旧代码时，保留失败的候选和日志供核对。源安装一旦重新写入须重新取得快照。
- 已发布但尚未开放时，先运行 `probe`。发布或开放中断时用原切点和同一子命令恢复；迁移命令会检查本机进程锁，只有原持有者已经退出时才归档旧锁并重新取得写权。存活、无法核实或来自其他主机的锁会阻止续跑。开放重试只接续墙钟高水位，已结算时间、暂停和原到期点均保留。
- 开放后的礼物、作品、消息投递及经历属于新代次。出现故障时先停写并完整保全当前代次、指针、配置、附件和两份库，再从新代次修复或恢复。旧切点供隔离核对；直接覆盖会丢掉开放后的记录。受管升级会保留可能已写入的候选。
- 冷备演练使用独立数据目录、模型关闭和 QQ 离线。核对原物、历史、暂停、`unknown` 回执以及旧礼物状态。旧待收礼物继续原流程，新礼物立即送达。角色实际接收材料后，才会留下对应的个人经历。

游戏服务继续使用安装控制目录的 `games/rooms.sqlite`。角色后端目录、原生会话日志以及语义检索环境也留在控制目录。正式备份按现有维护流程保管这些独立资料，世界切点另保管选中代次和媒体。

## 先准备可回退的新目录

1. 记录旧代码 commit、部署方式、进程/端口及两个 AI 的暂停状态。保留旧人格、模型会话、原生 QQ 登录目录、Docker 容器/卷/镜像和现有回退备份。
2. 为新项目创建单独的私有数据目录与端口。选择稳定 agentId，映射原 QQ 身份；不要把后端名当成主体身份。
3. 逐项对照 FEATURE-MATRIX.md。逐项核对目标网关扩展、语音格式和真实模型工具，不仅凭离线测试决定替换。

## 记忆预检与导入

```sh
npm run migrate -- --source /path/to/old-instance --agent agent-a --account 10001 --connection-map /private/connection-map.json --data /path/to/new-data
```

默认只读预检；只输出数量和覆盖缺口，不打印聊天内容。支持：

- `state/social-v2.json` 的 recentMessages/unread 窗口；重复消息幂等导入。
- `history/*.jsonl` 中具有 conversation/key、body/text、messageId 等字段的显式历史导出。
- 使用 `--legacy-db /path/to/old.sqlite --legacy-agent old-id` 指定旧 memories 表和原主体 ID，只导入该主体的笔记。

没有识别到的档案结构会明确报告，不能自动猜测人物、内容或来源。窗口可能已经被旧代码截断，无法恢复缺失部分。DSH/Codex 模型内部历史不在本版自动导入范围。

```sh
npm run migrate -- --source /path/to/old-instance --agent agent-a --account 10001 --connection-map /private/connection-map.json --data /path/to/new-data --apply
```

目标目录有进程锁时拒绝导入；已有目标数据库先用 SQLite backup API 做一致备份。导入采用事务、幂等事件键和迁移摘要。**旧文件不移动、不覆盖、不删除。** 旧笔记成为 `legacy.note`，不是伪造的过去日记；旧发送文本标为 legacy-unverified，不能当作真实投递回执。

旧状态的水位、未读数量、wakeConfig、最后回复时间保存在 runtime.legacy；新水位独立计算。导入会话保留暂停，不能自动发出积压内容。后续准备切换时，可在管理台“经历与日记”填写准确来源，手动解除该来源暂停；角色和全局暂停仍分别生效。基础人格需从原角色卡核对后写入新配置；本脚本不代写人格或从旧笔记推断人格。

## 导出与恢复

真实桌面渠道的公开时间线及各角色已读记录随记忆库保留。升级前尚未持久化的窗口消息无法补建。房间布局、物品及世界活动由同代世界库保存。单角色导出保留该角色的桌面经历和发言回执，恢复时不把这些记录写入目标实例的公开房间。

```sh
npm run export -- --data /path/to/new-data --agent agent-a --file /path/to/private-export.json
npm run export -- --data /path/to/restore-data --agent agent-a --file /path/to/private-export.json --restore
```

恢复含留言认知来源的归档时，`--data` 指向目标安装的控制目录。活动代次由安装指针选择，外置配置沿用原安装的 `--config`。命令持有该安装的进程锁，并以只读方式连接活动世界库。新导出把这类来源所属的世界 ID 纳入归档校验，恢复这些新归档时使用带此校验的版本。旧归档没有这一字段，恢复仍须在目标世界找到原留言 ID，并沿用对应角色的证据权限。

世界 ID 不匹配时报 `EXPORT_WORLD_MISMATCH`。没有配对世界或原留言缺失时报 `EXPORT_WORLD_EVIDENCE_MISSING`，应使用对应的完整世界备份，再重试同一角色归档。对已知撤回或该角色已无法访问的留言，恢复沿用认知来源清理，保留其余可校验记录。活动代次的选择或绑定损坏时，先修复安装或按成对恢复手册还原。

包含消息草稿的角色归档保留草稿和账本关联。导入的草稿只供查看，未决投递仍需核对。原库序号、发送审阅令牌、旧回合授权都不用于恢复发送。原有未包含草稿的归档仍可恢复。记忆库当前为 schema 12。世界与记忆需要一起恢复，参见[Gaia 成对备份与恢复](GAIA-RECOVERY.md)。

离线导出只读打开现有记忆库，旧版本结构在临时副本上升级。数据目录缺少源库时会报错。恢复会同时映射待处理唤醒的消息序号与已读水位。

恢复不覆盖已有目标主体。可以逐主体恢复到一个新 SQLite 数据库；跨主体冲突会事务回退，局部 seq 水位按需重映射，证据 ID 和日记修订保留。备份需另含 `media/` 和 `voices/`；JSON 中是媒体引用，不包含全部图片字节。凭据、角色配置和模型 home 需要按用户选择单独保留在本机。

## 旧语音、作息与任务

本轮不读取或复制现有私有语音、任务和人格。准备切换时先独立备份旧语音目录，通过新语音库导入并核对格式/标题；不要把旧本机路径直接当新 audioId。旧作息参数与定时任务须根据新 `behavior`/`scheduler` 字段逐项映射、在管理台预览，再确认启用。新任务以 SQLite 的 `@scheduler` 记录保存，导出恢复包含该状态；中断执行恢复为 unknown，不自动补发。

未迁移的旧运行状态仍完整保留在旧目录。默认主动参与、跨群与运维开关关闭，单纯导入资料不会解除它们。只将验收后需要的工具加入角色白名单。

## 两后端接入

DSH 使用生成的 `qq-unified-dsh` bundle，它声明独立 `qq-unified` preset 和 `qq-unified` MCP server。生成器不修改 DSH。使用 DSH 支持的本地 bundle/link 工作流安装到选择的 profile，先备份该 profile。核对 MCP tools/list、agentPresets/list、实际工具隔离和模型目录后再进入模型回合。没有 preset 时适配器直接拒绝，不降级到默认开发 agent。

Codex 的专用 home 位于新数据目录 `codex/<agentId>/home`；按 Codex 官方流程单独登录。不要把日常 Codex home 当作此目录。MCP 和动态工具由新桥接适配器管理。模型/强度可以在控制台编辑，实际可用性以对应后端目录为准。

## NapCat 与生产切换

已有原生/Docker 实例优先设为 `external`：新桥接只连接 OneBot，不触碰登录目录和现有启动器。

新托管原生实例配置 `process.command/args/env`，管理器只停止自己启动的子进程；工作目录在新数据目录内，不扫描/终止其他 QQ 进程。它不负责下载 QQ/NapCat 或自动完成手机认证。

新 Docker 实例需已有容器及 `qq-bridge-unified.instance=<connectionId>` 标签；管理器只有 inspect/start/stop，不执行 rm、volume rm、pull 或覆盖容器。现有无标签生产容器继续 external，不为添加标签而重建它。

后续切换顺序：旧 AI 保持暂停 → 新系统也暂停 → 只连接核对账号与入站记录 → 独立验证后端工具 → 经明确指令测试真实模型和 QQ 投递 → 最后单角色逐步解除暂停。不要让两个桥接同时代表同一 QQ 身份参与。

## 回退

新项目测试或切换异常时，先全局暂停并断开新连接，退出新管理器。旧文件、模型 home、原生登录与 Docker 资源从未被本项目迁移覆盖，因此可按原启动器流程恢复旧桥接，仍保持暂停核验。

如果仅回退新记忆导入，停止新管理器，将当前新数据库及 WAL/SHM 一起移动到另一私有备份目录，再用一致备份恢复数据库；不要删除原始旧资料。实际生产回退、QQ 重启与手机确认未在本项目验收中执行，不承诺无人值守恢复。

## 0.4.0 schema 3 的独立升级与一致备份

升级前先用 `npm run memory:backup -- --source OLD_SQLITE --destination NEW_BACKUP_SQLITE` 创建一致备份；这条命令只读打开源库，不触发升级，包含已提交 WAL 页面。目标路径必须不存在，验证 integrity_check 和 foreign_key_check 后才报告成功。

0.4.0 首次打开 schema 1 时，在单一事务中建立 FTS 和明确引用/撤回派生索引，回填现有原文并改为 schema 3。已使用早期 schema 2 的独立副本只需补建机器人已确认回复的引用索引，不重建 FTS。回复索引同时识别入站 reply 段和出站 payload.replyTo；未确认或失败的发送不会形成关系。失败回滚，不改写或裁剪历史。重复打开不重复回填；来自 0.3.0 的主体 JSON 导出恢复后由触发器建索引。日记历史版本和证据 ID 保留。大库回填会需要时间及额外磁盘空间，建议在独立副本先演练。

0.3.0 代码会拒绝较新 schema；回退代码时使用升级前的一致备份，不能假定直接打开 schema 3 可用。恢复也只写新路径，不覆盖生产。媒体、语音和选择保留的独立模型 home 仍需单独备份；SQLite 备份不是整套部署备份。本轮仅在合成数据中演练以上过程，未迁移现有生产实例。

## Self / schema 4

本轮新增 self、候选、意图、工作笔记、回合/退休记录和已见消息表。部署前先做一致 SQLite 备份并在新路径验收。旧 persona 只初始化首版 self；有旧模板但缺少独立 appearance 时，更新被拒绝，需由管理员明确保存原有外形或无固定外形，不能靠自动解析猜测。名字/外形变更及 self 变化都在下一回合安全同步。JSON 恢复要求目标主体所有表为空，并重映射事件/活动游标。回退旧代码应恢复备份到新路径，禁止旧代码写入 schema 4。详见 [工程说明](SELF-CONTEXT.md) 与 [验收证据](history/QUALITY-SELF-CONTEXT.md)。本轮未执行生产迁移。

## 迁移前修复：显式主体与档案格式

导入器现要求显式 `agentId`。近期缓存和 camelCase history 绑定所选源实例；用 `--account` 提供原账号，方向和发送者矛盾会拒绝。独立 QQ JSONL 用重复的 `--export FILE` 指定，只接受 schema_version=1 的已知原始来源；不能将重点对话合并视角当原档案导入。`--subject-map` 指向本机 JSON，例如 `{"10001":{"agentId":"agent-a","robot":"测试角色"},"10002":{"agentId":"agent-b"}}`。同一混合文件可分别导入两主体，其他已映射主体计入 otherSubjects，未知主体或矛盾行列入 rejected；有拒绝记录时 apply 整体拒绝。

```sh
npm run migrate -- --source /path/to/old-instance --agent agent-a --account 10001 \
  --connection-map /private/connection-map.json \
  --subject-map /private/subject-map.json --export /private/all-conversations.jsonl \
  --legacy-db /private/snapshot.sqlite --legacy-agent old-a --data /private/new-data
```

QQ 导出的扁平 text/at/reply/附件消息段转换为可查询的 segments，同时保存 originalSegments；来源、截断属性和原始时间字段均留存。缓存时间是旧缓存的观察时间，不能声称总是 QQ 原始发送时间。缺原时间存 unknown，缺方向存 unknown，缺 ID 不生成 QQ ID；所有旧消息仍为 legacy-unverified，不生成投递账本。旧 SQLite 必须匹配已知 memories/people/sightings/events schema，按 legacy-agent 显式选取；保留笔记主体、证据 source_ref、certainty、可见性、替代引用与修订审计。修订审计没有历史正文时，不伪造历史版本。pendingThoughts 和模型草稿排除。

同主体、同会话、同 messageId 只有一条导入消息；跨来源重复观察合并到来源列表，更完整的已知正文优先显示，其他正文与时间差异仍保留。没有 ID 时采用稳定来源、时间、方向、发送者和原序号/位置的保守身份；不按同正文或近时间合并不同来源。无 ID 跨来源可能重复，统计须注明，不能把保留观察数宣称为独立消息精确总数。`--source-id`、`--legacy-source-id` 和 `--export-source-id` 可为缓存、旧库和导出快照提供同一逻辑源标识，复制档案或增量导出时应保持它们稳定。未显式提供时使用原路径摘要。

已有目标先由只读 SQLite backup API 做包含 WAL 的一致备份，验证后才构造 MemoryStore 升级；备份失败时不打开目标。目标数据库及 WAL/SHM 的符号链接、硬链接均拒绝，防止别名指向旧源。导入事务失败时保留升级前备份和错误中的备份位置，恢复到另一个新路径核验，禁止用已升级副本假称升级前回退。目标必须停机；不要复制活跃 SQLite 主文件代替备份。

已存档快照不能代替切换时增量。记录每主体/会话的归档截止、源文件摘要、快照时刻和缺口，旧源继续归档时再次取得一致快照；稳定 messageId 幂等导入，无 ID 的歧义保留来源并人工核对。本轮演练结果与脱敏统计另列，不代表生产切换获准。

已有旧版导入记录按主体、会话和 messageId 识别，保留原事件 ID、来源正文和元数据后补充新观察；已有多个候选时明确拒绝，需先核对歧义。首次迁入已有会话时保留目标水位、会话及运行字段，只合并旧源元数据并设为暂停。别名 ID、发送者、方向、时间相矛盾时拒绝；缓存 text、plain、tail 语义不同，分别保存，不能因 plain 更短而丢掉引用或尾段。

## 连接连续性与 schema 5

导入聊天必须显式提供账号到目标连接的绑定：`--connection-map /private/connection-map.json`，例如 `{"10001":{"agentId":"agent-a","connectionId":"qq-a"},"10002":{"agentId":"agent-b","connectionId":"qq-b"}}`。同一账号、主体和连接不得重复或矛盾绑定；缺映射的行拒绝。缓存/history 使用 `--account`（或唯一 subject-map 账号），QQ 导出按 robot_qq 选择绑定。目标已有 `config.json` 时自动核对角色连接和连接账号，也可用 `--target-config FILE` 明确核对准备配置；未提供配置时结果 `targetConfigChecked=false`，不能声称已核实正式连接。

已迁入的空连接记录在导入事务中补绑；保留 UUID、seq、来源观察、原文和处理水位，重建明确关系与时间索引，涉及会话保持暂停。旧来源有多个账号、与绑定冲突、同一消息多个迁入候选，均拒绝整批。更早且没有账号证据的记录须有本批唯一兼容来源重放支持；缺证据不能猜测。绑定写入 runtime 的 `@migration-binding` 并随 JSON 导出，已有绑定冲突需要先独立核对，不会自动跨连接合并。新消息身份包括目标连接；已有导入键保留，通过兼容查询复用原 UUID。

schema 5 新增可靠消息时间的派生索引和事件更新时的关系刷新。账本 seq、已读水位及原记录不重排。缓存观察时间、未知时间不作为可靠发生时间；新取得的不同可靠观察可以更正所选时间，原时间观察仍在来源列表，并记录 timeProvenance。相同旧观察的重放不覆盖后来选择；没有源版本的 A→B→A 无法区分更正与旧快照重放，保留已有选择与全部证据，不推测来源新旧。搜索锚点仍按账本游标分页，锚点的邻文按消息时间及 UUID 排列；时间展开使用独立 aroundCursor，不能作已读水位。具体见 MEMORY-DESIGN.md。

JSON 多主体恢复把会话水位按原账本边界对应到目标主体的本地 seq，避免新库中尚未处理的消息被旧数字跳过。0.5.3 前黑话学习留下的 `slang` 状态原样带过，不再映射也不再读取。Self、日记、回合与归档引用保留，派生索引按恢复后的记录重新生成。

先做升级前的 WAL 一致备份，再打开 schema 5。旧 schema 4 代码会拒绝 schema 5；回退应把升级前备份恢复到新路径，并用实际旧代码读取。JSON 恢复从原事件重建派生索引，无需导出派生表。数据库备份仍不包含配置、凭据和媒体。最新全量历史与正式连接/切换验收仍需另行完成。

## 消息编号别名与 schema 6

网关更换后，后端编号不一定相同。先核对已有审计映射及原始观察，再准备本机版本 1 的别名清单，通过 `--message-aliases FILE --alias-source ORIGINAL_EVIDENCE_FILE` 导入；多个原始证据文件重复传 `--alias-source`。原证据是含 robot_qq、conversation、native_message_id、message_id、record_digest、match_basis 的审计数组。导入器验证文件 SHA-256、逐条编号对应及匹配依据、目标记录来源观察摘要、显式账号/连接绑定及唯一性，不做正文或时间相似度匹配。审计数组与规范清单须同时提供；转换时必须逐条核对来源、完整性和已发生的引用编号转换，保留原文件。

清单顶层为 `{"version":1,"aliases":[...]}`，每条包含：

| 字段                             | 内容                                                                              |
| -------------------------------- | --------------------------------------------------------------------------------- |
| accountId / conversation         | 已显式绑定的账号及 `group:` / `private:` 会话                                     |
| archiveMessageId                 | 目标档案保留的原编号；目标必须唯一存在                                            |
| namespace / messageId            | 当前网关编号命名空间和该网关实际编号；`archive` 保留给档案                        |
| evidence.sourceId / sourceDigest | 有界逻辑来源标识及 `--alias-source` 文件 SHA-256                                  |
| evidence.targetDigest            | 目标 `payload.migration.sources` 中同账号来源观察的 digest                        |
| evidence.basis                   | 已核实的 `verified-sequence`、`verified-observation` 或新原生记录 `native-record` |

目标连接须配置相同的 `messageIdNamespace`，默认 `onebot`；显式 `--target-config` 会校验它。不同网关编号空间应使用不同稳定名称，不复用已有空间表示另一种编号；同一 namespace 下一个目标只能有一个编号。缺源、冲突、缺目标或账号不符会拒绝整批。可对已导入目标补充别名，无须改写旧 UUID、message_id、账本 seq 或时间索引。补充和重复导入不会推进水位；无稳定身份的疑似重复继续保留。

schema 6 新增 message_aliases 和 message_observations。明确别名解析统一用于双向回复/撤回关系、场景引用、证据追溯和发往当前网关的引用；没有当前网关编号时拒绝发送该引用。用户只给编号而跨空间存在多个目标时拒绝猜测。旧记录缺显式空间时，只允许不歧义的兼容解析；不会凭相同文本合并。运行时同一消息再次观察保留到独立观察表，原文、来源、发生时间和已读边界保持；不把重复观察作为新来信唤醒。连接不能在同一迁移绑定下换成另一账号。

两个新表随主体 JSON 导出恢复；外键、主体/连接/会话及来源校验均保留。仍须在首次升级前执行只读一致备份（CLI apply 自动先备份），使用实际 schema 5 旧代码读取升级前备份的新路径恢复副本。旧代码不能打开 schema 6；新 schema 备份不能替代升级前回退。媒体、登录、配置和模型 home 不在数据库备份内。

## 旧版小窝布局数据的去向

旧布局版本写入主库的 `home_identities`、`home_layouts`、`home_operations` 及房屋、作品和用量表，是统一迁移的输入。候选代次完成对账后，房间、布局、作品、使用记录与回执由世界库保存。原私房及公共空间沿用有效授权。单角色记忆导出用于角色资料；恢复整个小窝需保留同代两库、配置及资源，见[Gaia 恢复指南](GAIA-RECOVERY.md)。

## 留言板新安装默认值

新安装的 `defaultConfig()` 和初始化命令显式写入 `board.enabled: true`。配置 schema 对缺少 `board` 或 `board.enabled` 的输入仍使用 `false`，因此读取旧配置、启动旧实例、保存规范化后的配置都不会静默开启留言板；已有明确的 `true` 和 `false` 原样保留。只改新安装模板，不升级数据库、不迁移帖子，也不改现有实例的工具权限。需要开启旧实例时由管理员明确修改。

## 说说审批数据

为修复回合结束后审批丢失，增量创建 `qzone_approvals`，保留 schema 6、现有配置默认值与工具白名单。申请正文和来源属于私有资料，只从管理员接口展示，不写普通记忆事件或运行错误日志；完整 SQLite 在线备份会包含申请与发送账本，须一并恢复。不要单独恢复审批表而丢弃投递记录。

单角色 JSON 导出新增可选的 `qzone_approvals` 表，旧版导出缺少该表仍可恢复。新导出恢复时保留编号与终态历史，将待审或正在发布的申请设为取消；导出文件不能携带实例发布授权。完整数据库恢复可保留未过期待审稿，需重新由管理员明确批准；中断发布依据同一 `requestId` 的账本结果关闭，不自动重放。

本次不修改开关或扩充权限，已有 Qzone 开启角色改为使用具体正文审批，原通用回合授权不再批准任意说说。工具说明变化可能使受影响模型会话按现有契约正常退休，持久经历、日记和 Self 保留。回退须使用升级前配置及一致数据库备份，旧版不能承接此审批流程；新版 JSON 导出不要交给不认识该表的旧版恢复。

## 输入状态升级与基线预检

数据库升级保留逐版本的输入处理状态、草稿和投递事实。旧库能明确推导历史边界时沿用该边界。已知缺口仍需处理。缺少可靠边界的聊天会报告需要确认历史基线。

先为待升级数据做一致 SQLite 备份，在隔离副本中完成 schema 升级。让副本的数据目录包含其对应的 `config.json`，随后用只读预检生成私有清单。清单包含角色、连接、账号、聊天、消息命名空间和基线证据摘要，以及历史输入、缺口、未结束草稿、未知投递的数量。清单不包含聊天正文或凭据。

```bash
node scripts/input-state-preflight.mjs preview --data UPGRADED_COPY --manifest BASELINE_MANIFEST.json
```

逐项核对标有 `needsConfirmation` 的聊天。另存私有批准文件，填入原清单的 `digest`。每项须给出清单中完整的 `scope`、所选的历史输入序号 `closedThrough` 和确认理由。可以选 `0` 保留所有历史输入待处理。下面的序号和身份均为占位值。

```json
{
  "manifestDigest": "清单的原始摘要",
  "choices": [
    {
      "scope": [
        "example-role",
        "example-connection",
        "10000",
        "group:20000",
        "onebot"
      ],
      "closedThrough": 0,
      "reason": "暂不确认旧消息的处理边界，保留历史待处理"
    }
  ]
}
```

```bash
node scripts/input-state-preflight.mjs apply --data UPGRADED_COPY --manifest BASELINE_MANIFEST.json --confirm BASELINE_APPROVAL.json
```

统一世界的安装应给 `--data` 传控制根目录。预检可以在线只读，读取的是当前已开放代次的配置和记忆库，生成的清单绑定该代次。应用时桥接须停止，脚本取得控制根进程锁后重新核对代次配对。脚本在单一事务内验证清单、当前角色绑定、所选范围和范围内输入版本。原范围变化时重新预检。预检后新到的输入保持未决，已知缺口和重开的版本继续保留。默认须处理全部待确认聊天。明确接受部分升级时可在批准文件中加入 `"allowPartial": true`，其余聊天保持受限。保留清单和批准文件作为私有运维记录。

逻辑导出 v3 包含输入算法版本、scope、逐版本事实和完整性清单。支持读取 v1、v2 和 v3。校验和用于检查文件完整性。普通逻辑导入重建待确认的本地基线，保留可映射的已知缺口，历史处置留在源归档供核对。换账号、脱敏或重新计算校验和不会授予处理或发送权限。整库一致备份恢复可保留精确处置。两种恢复都从新的回合重新建立展示证据和发送凭证。

## 梦境影响关系升级到 Schema 12

打开旧库时创建按角色和认知版本索引的 cognition_influences 表。旧资料不回填推测的上下文关系。新版可以恢复不带此表的旧角色归档。恢复旧程序时使用升级前的一致数据库备份；旧程序会拒绝打开更新的 schema。

## 梦境记忆升级到 Schema 11

升级前保存一致的 SQLite 备份。框架根据署名、回复目标、已读位置和已读提及建立角色与留言的关联，只保存条目 ID。旧版本没有留下阅读记录的单帖浏览，在角色下次打开后建立关联。整库备份保留共享留言板；单角色导出不含留言板及其阅读索引。恢复角色时重新从目标留言板整理，缺少原文的留言证据按来源删除规则处理。回退时使用升级前的数据库。

## 梦境记忆升级到 Schema 10

启动前请创建一致的 SQLite 备份。数据库升级保留现有角色、水位和证据，日记修订与纠正的序号从已消费位置之后继续分配。新增证据记录具体日记版本；旧证据只在能够确定唯一修订时自动绑定。版本存在歧义的旧认知转为有争议，原始日记仍可通过记忆页查阅。若需运行 Schema 9 或更早的程序，恢复升级前的数据库及对应配置。

## 梦境记忆升级到 Schema 9

引入梦境记忆的版本将主 SQLite 的 `user_version` 升至 9，建立长期认知、来源证据、关系、修订、运行记录、分区检查点、幻想梦与醒来摘要八张表。即使所有角色都关闭梦境，数据库也会升级。升级前用 `npm run memory:backup -- --source OLD_SQLITE --destination NEW_BACKUP_SQLITE` 创建一致备份。回退到 Schema 8 的程序时，恢复升级前的数据库和对应配置。

单角色逻辑导出仍用 v3，包含该角色的梦境表。旧 v2、v3 归档缺少梦境表时可照常恢复。将角色导入已有其他角色的数据库时，事件检查点按导入后的事件序号映射，仍从原批次之后继续整理。

Schema 9 后续补充了删除传播触发器。首次安装时以及恢复角色归档后，框架核对认知证据指向的原始事件、日记或纠正，并清理已缺失来源的派生版本。原有备份是制作时的快照，仍按其创建时间和保留策略管理。

## 已开园实例升级到花园手帐

启动时在现有主 SQLite 中建立花园事实、植株档案、历史起点、便笺已读位置与邻株发现记录；完整在线备份会一并保留。已有植株继续使用播种时的照料规则，现有花园默认经典照料。管理台可在「花园设置 → 照料方式」中为今后播种选择安心，或明确选择同时保护仍在生长的经典植株。旧园里可核实的播种、照料、收成和日事件会回填，未保存的发生时刻保持未知。
