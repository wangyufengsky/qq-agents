# U0 设计三：世界历史、角色经历、回执与 Life 恢复

审计基线为 `b6d6570e3ccca00ac12b78cb6701db63a58d18a7`。本设计为 U5/U6 的实现与验收依据。主人格契约允许角色跨场景重读实际接收的普通经历，要求保留出处、受众、代际、撤回，以及无关授权仍有效。世界事实、工具执行回执、模型接收回执、角色主观判断、消费水位分别是独立证明。

## 权威与迁移清单

| 现有数据与实际调用                                                                                                                                                                                                                                                    | 目标权威与映射                                                                                                                                                                                                                                                                                      | 验收                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Gaia `events`、`society_event_audiences`、`society_event_members`、`avatars`、`activities`、`scheduled_rules`。Host `visibleEventsFor` 整理原生和 Society 投影，`societyEventsFor` 另有棋局与当前访客过滤。                                                           | 保留 `worldId`、原 `seq`、原生因果、原成员和 Avatar ID。保留 1:1 活动/到期引用与结果，以 Gaia 历史层实施原投影。                                                                                                                                                                                    | 相同游标、房间与访问范围，迁移前后已知原生事件与根等价。                                                                      |
| `garden_facts` 含 id、逻辑 clock、植株快照、来源、actor、detail、unique_key；`garden_history_start`、`garden_plant_archive` 解释缺失的旧历史。Journal 对普通/公开/私礼使用不同投影。日历、纪念、故事、配方、邻居记录依赖它查询来源。                                  | Gaia History 下的旧园艺历史分区保留精确历史载荷和原始顺序，使用新引用旁附 plant/plot/lot 等映射；保留旧投影以及当前资产转移限制。园艺读标记按 `reader + through_id` 保存原分区序。历史读取不会接管现存植物、经济或物主状态。                                                                        | 公开投影省略私字段，私礼仅原获准接收方，纪念/日历/配方/园事按原时间及来源查询。旧 archive 不因缺少现存物件而丢。              |
| `home_social_events`、邀请、访问、授权、`home_social_messages`、读游标、context、window、turn、inference reservations、handoffs、dispatches、outbox。Social 代际、目标双方、fence、epoch、terms、policy revision 都有独立意义。                                       | 依据邀请 ID、visit ID、双方代际、`(visit,sequence)`、独立事件 sequence 迁入。保留 recipient_viewed_at、读水位、撤回/隐藏/清理位和修订；context/history_cursor 属对应主体与目标。会话仍归 Psyche。原已撤销、过期访问维持相同结果。保留额度、运行票据和 outbox 的状态，不通过重建邀请或消息恢复它们。 | 已读双方不同进度，房门撤权，引用旧私聊，迟到结果和未知提交无重放；已清理正文无复活。                                          |
| Memory DB 中 `board_entries` 等，`core/board.mjs` 维护条目/评论/回复、read/mention、作者、撤回墓碑及重述血缘；`dream/schema.mjs` 用旧 board 记录及水位回填 encounter 并在发布时登记作者 encounter；`dream/purge.mjs` 收到隐藏/删除触发后清除依赖。                    | Content 迁到 Gaia 权威，原 postId/entryId、seq、parent、reply、重述与撤回标记保持；当前存量 encounter 在 Psyche 原样保留，迁移不补造 encounter。新的实际交付/作者交付及撤回通过 Gaia 权威和 Psyche 接口衔接。                                                                                       | 恢复旧 seq 下尚未读与已读；撤回父贴封闭子评论和间接证据；同 ID 的旧帖子仍可解析。旧表拒绝访问后启动时不再运行旧回填/trigger。 |
| 现有 Gaia `receipts` 是管理员命令账本，`avatar_receipts` 按 Avatar；`habitat_requests` 是跨库 reservation，见下文。旧 `garden_actions`、`home_operations`、`home_social_operations`、`story_requests`、`garden_delegation_requests`、board 请求索引各有独立命名空间。 | 目标领域保留可验证的旧摘要、原结果、操作时间、权限绑定和状态；事务内一次提交领域变化、事实、回执。保留旧端参数的等价规则，包括撤回投影。                                                                                                                                                            | 旧客户端、原生客户端交错重试不重新扣费、写信、送礼或登记经历。                                                                |
| Memory `gaia.experience`、日记/版本、记忆纠正、Dream 证据及衍生、Self、普通意图和会话引用；`world_intentions`/revisions 的事件类型、对象、反馈如下。                                                                                                                  | 保持 Memory event.id/seq、dedupe、body、payload、各主观条目 ID/版本、归属、Psyche 水位。世界证据读取转向 Gaia History。保留旧文本及引用键并按作用域解析。                                                                                                                                           | 历史迁移前后可回忆同一事实，过期身份/已撤回资料不可作有效证据，阅读无关材料后已获准行动仍可用。                               |

## 历史分区与引用解析

1. 原 Gaia 事实保留原有实时序列，旧历史使用同一查询契约下的独立只读分区。源域标识至少区分 Gaia、旧园事、旧留言、旧访问及各访问会话消息。归档层以 `(worldId, sourceNamespace, sourceKey, necessaryScope)` 唯一约束；与已迁当前对象的关系由经 U2–U4 验证的 alias 保存。对象 alias 按旧域、原标识、必要代际和作用域，禁止按名字认同。标签允许无有效当前对象的历史快照。唯一映射由迁移事务持久化。既有花园 evidence 的旧 plantId 保持可回读，当前操作时解析到新权威对象。
2. 历史查询结果保留源序、原时间及其时基、参与者和当时代际、受众标签、撤回与当前权限状态、请求键、已知因果根。旧园事的 clock 是运行时间，Gaia at_ms 是逻辑时间，board/来访各自含真实时间字段。旧 `GardenJournal.record` 对某些回放明确将 clock 置 NULL 并设来源为 legacy，NULL 与未知关系原样保留。跨源稳定展示可使用分区/源序元组并明确是导入顺序。时间接近只可用于展示，不可作为同事实、同代际或因果关系证据。
3. 历史分区批量导入与运行期命令/事件分发分离。导入过程仅更新快照、alias 和迁移日志，不调用 Life、Dream、奖励、待发提醒、QQ 或工具结果提交。保留同一 `unique_key`、原生根、历史撤回。如果多个源真实描述同一次操作，只在持久请求绑定、外键或现有源回执可互证时联到同根；只有重名或相似时间的记录分别归档。禁止为了补审计编造送礼或观察。
4. 解析既有根键 `gaia:<worldId>:<seq>`、`gaia:<worldId>:garden:<id>`，以及原 board postId/entryId、旧植物对象 ID、活动 ID 与已知作品来源。历史根键、Memory 事件 ID 保持读取兼容；已证明同根时 Dream 去重层可通过受控关系比较别名，保留原证据 ID，不回写全部历史。兼容解析结合角色、代际、操作、场景与原访问；可解析只说明资料存在。不得把跨角色、访问失效及棋局权限的资料作为可见或可行动依据。对任意日记自由文本和模型内部上下文不作批量字符串替换。
5. 源缺失分开对待：以前就缺失且无法证明的引用登记为不可验证并保留原文字；迁移新产生的缺失、同一映射键指向不同对象、原可验证私有引用无法维持访问时阻断切换并给出脱敏来源统计。缺失旧代际时按原确立的公开投影读取，私有以留存的代际或受众证明为条件，禁止将归属推定为当代。

## 请求幂等与在途回执

`reserveHabitatSource` 先占 Gaia 世界内请求，由 `hash([worldId,agentId,generation,requestId])` 映射旧源请求。原 Gaia 参数摘要包含操作、目标、版本及参数，记录还绑定 place 和 generation。旧侧 layout 用 `(sceneKey, requestId)`，私房按 generation；garden 用 `(actorKind,actorId,requestId)` 和原 digest；board 同一作者与请求 ID 由条目携带且父贴/条目撤回可改变回执投影。Gaia `habitatActionStatus` 还校验当前位置、可用服务、操作及代际。已有原生或旧回执均须按各自权限检查后才能披露。

- 同切点建立外层和已定位内层的确定性 alias。外层有、内层已提交时，导入原始结果与投影规则，即使旧进程未返回结果也可查询确认。board 已撤回或父贴撤回返回 `visibility: withdrawn`，仍然保有提交证明。layout 从已经取得权威的路由读取回执，迁移中源/目标一致性按原 freeze/ledger 汇合规则核验。
- 外层有、内层没有时保持 unknown，保存其 scope 和 digest，不能升级成已提交或自动重新执行。原本仅单库事务且经齐整快照、权威完整性和无其他副作用证明提交不存在的请求，可以通过已有明确失败/未提交规则收敛；无可靠证明时仍可查 unknown。发生已证实尚未开始与不确定的外部动作时，保留其原义并分别恢复。
- 相同旧请求以原 canonicalization、作用域、原 payload 摘要或旧领域的业务等价规则验证。历史 hash 不可反推原 payload。跨工具适配时，若 native/legacy 入口交代可逆的参数映射与已建立的 alias，两个重试都呈现同一结果；只有相同字符串、请求语义无法证明等价时判冲突。没有桥接关系的同名旧请求在原本相互独立的命名空间内保留。新操作先正规化至同一领域命令和幂等键，在请求作用域内事务提交。回执重读不调用行动执行器，呈现后的 Memory 去重仍验证原 per-role 证据键。
- 园艺旧账本缺 generation；用已存 fact、明确桥接、经过证明的历史身份关联补充代际。墓碑继续阻止重新执行，不允许新代角色凭相同 requestId 取得旧代的私有结果。曾公开的公告保留原公开投影。旧园艺仅对赠礼动作和 choose_event 将 generation 纳入 digest，有些行无法用该字段证明行为者代际。
- 新礼物按维护者已确认的统一规则立即归收件人，交易事实、归属更新和请求结果在同一事务内提交。旧已完成的直送、接受、拒绝结果按原状态解释；已有待收礼物保留原收件人、代际、占有/锁定关系、有效处理入口和回执。迁移过程中不代为接受、不返还或重复投放，也不新发提醒。测试同一份新礼物分别用原生和旧工具重试，只改变一次所有权、只扣一次库存；同测旧待收礼物迁移后仍待收，原收件人只能结算一次，其他代际或对象无法领取，既有礼物与证据仍可查。

## Life 单一消费契约与迁移水位

实际链路是 `Subject scheduler → GaiaLife.tick/next → dispatchLife → beginLife → functional-contracts.beforeInputSubmitted → submitLife/finishLife`。当前 `runtime(agent_id,'@gaia-life')` JSON 有 worldId/generation/epoch/worldSeq/gardenSeq/nextAt/queue。两个水位是扫描过的源位置，包括被可见性筛掉的记录，并非已亲历、已提示或已提交。World 页按 `visibleEventsFor.nextAfter`；Garden 页按最后检查的 raw id，页面上限当前 48。在 garden 以当前地块可见性、类型和时钟判断相关性，私礼不适用。新/不匹配代际以当时两边头作为初始水位。队列持有源引用和去重 key、优先级、readyAt、expiresAt、尝试次数、状态、绑定 turnId 或意愿、settledAt。它本身不产生亲历。当前预算另外存在 `runtime(agent_id,'@subject').gaiaLifeBudget`、checks 和预约字段。

切换时依次执行：

1. 排空仍可完成的回合，冻结 Gaia、园艺与 Life 调度，记同切点 `W=MAX(events.seq)` 与 `G=MAX(garden_facts.id)`、历史素材及每个角色运行状态；无某类源时明确空分区。保留 `worldId/generation`，单独登记水位超前、错 world、错代际的旧状态。错世代与新角色维持旧初始化语义，不继承他人待办；水位超前表明快照不相容，需对账后启动对应角色。
2. 已有匹配状态的新实时扫描水位仍为旧 worldSeq，后续扫描原生 `(worldSeq,W]` 和 `>W`，继续使用既有可见性/相关性。对旧 Garden，仅为此角色放入一次性真实待扫区间 `(gardenSeq,G]`，暂存归档分区续读位置及高水位 G，由统一消费入口逐页读到 G 并在保存水位的同一 Memory 事务提交队列去重。这个过渡区间只消费源库原已有、每角色尚未扫的事件。完全归档历史不落入常规实时 feed，新写入只入 Gaia 历史实时序列。队列中可能已有低于旧水位的待办，单独迁移并复用事实解析；不能凭水位剔除它们。迁移只记过渡计划；切换后按原 `lifeAvailable/#scope` 条件开始扫描。休息、预约、忙碌和预算仍约束模型派发及提交，扫描本身不预留预算。原双源未扫记录不存在可靠全局先后，过渡期间每次 tick 先读至多一页原生实时范围、再读至多一页旧园事，两个源都能前进。原生页可穿过 W 进入新事实，旧积压和新事实相互不阻塞。过滤后为空也按已扫描的源水位前进，结束时收敛至 G，无需保留第二个实时消费源。未扫描的事实符合条件时，从首次实际入队时间开始计算机会期限，不按原事件年龄或导入时刻倒推。
3. `pending` 保持原 id/key、时间窗口和尝试计数；搬迁不刷新 expiresAt、readyAt 和 nextAt，过期按原墙钟策略淘汰并可审计。原 10 分钟机会、30 秒间隔、3 次上限和 24 小时终态去重窗口由原规则维护。迁移不做额外 trim；正常消费继续按原 8 个排队与 32 个终态限制。保留原生社会根的去重和旧花园事件组 key，映射后不要因实体新 ID 再排队。对合并后等价且有证明的同事件根在队列解析时去重。
4. `reserved` 在切点进程消失时按既有 epoch 语义收敛为 `unknown`，维护既有 check 计费及预约状态，保留可核验的 reservation/turnId 对账；`presented` 不再次执行，`unknown` 保持未知，均保持既有晚到确认与幂等结算条件。仅当可证明未提交时使用原 `finishLife(...,'not-submitted')` 语义，撤销该次 check、按同预约条件恢复下一检查时间、按次数上限与退避恢复排队。晚到结果只可匹配原绑定及恢复时仍合法的回执，不将未知重置成可重跑。确认接收提交只表示这次输入交给后端，世界事实已变更或角色有另一个亲历需要独立证明。
5. `beforeInputSubmitted` 继续二次校验可见权限、意愿、预约及并发冲突；遵守 QQ、梦、桌面和其他回合优先级。迁移写入不得改变原有效权限：旧总开关关闭、未入名单、暂停、工具不可用不会启动付费推理。状态保留可查；新设授权后仅按原初始或有历史水位的语义继续消费。
6. 园艺到期、访问、活动、待领赠礼与借用按 U2–U4 的领域状态机和已有交易证据恢复；归档历史不给到期器发重复事件。社交恢复按原重启和灾备区分。`SocialStore.interruptRuntime` 是正常重启边界，旧 active window 进入 interrupted，queued/claimed dispatch、queued/running/reserved turn 中断，关联 pending/claimed outbox 取消，context 升 fence/epoch 作废。保留逻辑访问及其原期限、授权范围、额度和账本，不重排这些原本会中断的社交推理，未证实的提交维持未知。常规迁移禁止调用 `invalidateRestoredAuthority`；老备份灾备恢复按既有显式失效流程关闭社交、撤销旧邀请和访问并保留审计。对照同一访问与运行票据在两条恢复路径的区别。

## Psyche 证据、撤回与意愿

- `gaia/experience.mjs` 的 `stageExperiences` 有独立的实际工具输出授权与 commit，保留 expected wire、接收时角色、工具、worldId、逻辑时间、turnId、source、observedAvatarId 及 dedupe。迁移不调用 `stageToolOutput`。未交付、裁剪/改写、失效 epoch、权限收回均不换成 `observed`。原生作品与社会事实通过 `confirmedWorkSource`、`confirmedSocietyFact` 鉴权和证据比对；首次投递使用当前可见和受众裁决。已经接收的普通经历重读须验证原角色接收证明、持续身份、证据有效性及仍需维持的权限。休息、关闭 Life、离开世界名单或切换到 QQ、桌面和主人格本身不撤销可回读的经历，用历史读取能力访问证据，避免统一要求 active boundWorld 或仍在原地点。对访问授权到期、来源撤回、棋局外部访问和代际失效仍按材料自己的规则拒绝。
- `memory/world-experience.mjs:gardenCareFact` 的旧证明必须匹配 exact id、water、source=action、agent actor、`detail.actorGeneration`、clock 和原植株快照。目标 `currentGardenCareFact` 改读历史分区，比较现世代、activeMs、plot、plantId 和受限名称投影，保持已有世界根。工具输出校验及 `core/recall-boundary` 的当前证据裁决接同一权威。
- 旧 `tools/board.mjs` 在返回前会先 noteRead，有些分支还会 seeMentions。Dream 曾从已读水位、作者、提及记录回填 board_encounters。这些已有标记逐条保持原语义和证据强度，不能升级为 wire 精确接收，也不回填缺失的精确回执。新读取沿用旧工具发现、会话、访问、配额和读取范围，仍核各工具自身授权，不引入必须入驻、必须在房间或者另耗一个动作额度的限制。浏览器和管理台轮询不能登记成模型已读。
- 新角色读回执绑定准确投影、受众、entry IDs/修订、turn 和持久接收键。只对通过 wire 和最终授权验证的实际交付推进新的已读位置、已看提及和 encounter。用稳定接收键把主库接收记录及 encounter 在同一事务提交，跨库内容读水位及提及标记用幂等待同步记录推进。同步间隙以本角色已确认的接收记录合并去重，防止接收后故障时重复报未读或重复生成经历。交付前断点或结果裁剪不产生接收证明或消费水位，提交不确定不可推定亲历，查现存的实际交付证明再收敛，禁止重放模型调用；内容撤回后即使迟到 receipt 也不能补造可引用内容。发帖者的原始创作证明与读帖回执独立。
- RoomSlot 与 Board 撤回持久语义不同。`Rooms.room_retract/moderate` 写入空 title/body 并用状态、修订保留当前槽位，旧来源和证明按 `RoomStore` 清除，不从收据或旧备份补正文。相反，`Board.hide` 只写 removed_at、移除者并取消置顶，原始 body 仍在储存层。迁入后保留此可核验的原始记录和墓碑，正常工具及历史投影隐藏被撤回正文，管理员现有 includeRemoved 能见墓碑/标题，以及其原有权限可见的未移除评论；对应角色证据与公开子评论不会因管理员仍可查看而继续可用。管理员检索、迁移档案或用户导出也不能读回标记移除的正文。原始物理记录仅存于原等价权限保护的内部存储及整实例运维备份。
- Dream `source-filter` 仅把既有有效的 `gaia.experience` 识别为角色经历，保留 scheduler 的根去重及 lineage 对多根、转述和不完整证据的处理。撤回的世界事务同时持久化受影响事实、因果根/来源失效围栏和带唯一键的撤回传播任务。撤回一经提交，所有读端立即按世界权威过滤直引及间接依赖的材料与缓存，包括 Memory/Dream 检索、摘要/候选/影响、模型组装与最终提交、日记/房间导出的引用和角色包导出。跨库期间不能仅凭本地清理状态给材料放行，读取暂时无法核验则按原撤回策略省略/遮蔽涉及的资料，禁止发出正文或派生摘要。导出先生成受保护的暂存文件，在对外提供前复核所用来源和世界撤回水位，期间有相关变化则重建或终止；原导出已有的 checksum 对实际给用户的内容重新计算。用稳定撤回键在 Psyche 事务幂等调用现有清理和记录处理水位，重启补做；世界与 Psyche 日志对账通过后才解除相应暂缓读。保留未受此证据限制的原稿、普通经历和行动权限。旧 `dream_privacy_board_hidden/delete` trigger 的替代就绪后才能阻断旧表。
- `world_intentions`、`world_intention_revisions` 按角色与 worldId 持久，保留 goal、id、状态、revision、更新时间和已看到的 `action.requestId/status/eventSeq/activityId`。保留旧 eventType/entityId 通过受控匹配兼容，新领域事件和旧园事命名只按确定语义对照，包括请求和活动实例关联。读取当前动作状态不代表角色已收到终态。继续只在授权呈现 commit 更新已有 running 意愿，已完成材料及旧 revision 不被较旧的 running 回执覆盖；迁移不执行意愿、不给它新授权。
- 普通 per-role 导出 v3 包含 Memory/Dream/runtime/世界意愿，不含世界权威与 alias。继续支持已有格式并保留其引用，明确单角色独立导入需要相配世界才能验证其证据。在缺少匹配世界时保留私人记录与原 ID，引用以不可验证处理，禁止恢复会触发动作的未知调用。完整恢复演练使用配对 SQLite 与资源清单，核对一致切点、世界 ID、双边 digest 和迁移状态。

## 需要明确决定的历史信息缺口

- `home_identities` 每 agentId 仅一行，旧退出时可保留最后代际，再加入会 replace。历史 board author/read 与 garden action 键本来不含代际；只可从明确关联补充。默认设计保留原名称、公开投影及未知代际标记，匿名或无法证明的私有记录仅保留在受限归档。若真实盘点发现此前可读私有内容因证据遗失而会变成只可归档，应报告数量和受影响流程并请维护者决定可证实补录范围。没有证据的旧时间保持 NULL。
- 新旧调用对历史请求的参数不等价时，历史键只作明确查询或冲突，保留原行为无需为旧历史构造参数。若产品要求任意旧请求直接用全新参数重试且返回旧结果，需要 U3/U4 按领域确认可验证的语义对应范围，超出范围的兼容行为由维护者决定。

## 审计与切换验收

1. 以旧-only、Gaia-only/已有 Gaia、双源历史与重名 ID、布局未迁/已迁/中断、缺失代际与 NULL clock 样本分别制作脱敏夹具。按角色和代际、源分区、事实类型、回执状态、证据有效性及旧水位导出计数和摘要；逐请求、逐引用对账，而非合计比较。
2. 在同场 fixture 创建已经消费、低于水位但已排队、未扫描、无相关性、已失权及切换后的新事实。注入 pending/reserved/presented/unknown、not-submitted、终态迟到确认和带预约的额度。验证暂停、活动截止、角色新代、旧总开关关闭，及多页扫描直到旧积压清空，迁移阶段记录模型调用、经验、奖励和发送都是零。
3. 按现有 `gaia-experience.test.mjs`、`gaia-cognition.test.mjs`、`gaia-consolidation-life.test.mjs`、`gaia-habitat-garden.test.mjs`、`gaia-habitat-visit.test.mjs`、`gaia-embodiment.test.mjs` 及 `dream-board-lineage.test.mjs` 拓展断点：刚占 habitat ID、源事务已提交而外层响应丢失、撤回父贴、证据已读然后离场、关闭 Life 和跨渠道续读、代际切换、第三者检索同私人根、请求重试跨工具、布局路由切换。向导后的同一花经历同时能解析旧园事根和新实体谱系。
4. 执行冻结后/归档部分写入后/水位和队列事务前后/撤回 outbox 前后的强杀和重复运行。暂停传播 worker，先撤回父贴或收回房间显示，再试 Memory/Dream 派生、模型输入、角色包导出和管理端投影，核对撤回生效早于 Psyche 清理，其他读写照常；恢复 worker 后验证只有一次清理。验证旧重启语义下社交队列取消和访问保留、显式灾备撤权；Life 的两条扫描同时存有积压时新事实可前进，连续空投影页游标仍增长，符合条件的旧事实首次入队获得完整原期限。同一切点摘要不变化，已提交世界动作不重做，未知不投递，读取保持一致。对新版本写入后的恢复保留增量并按整站恢复方案处理。
5. 在隔离副本精确阻断旧园事、回执、旧社交及旧留言表，取消旧资源路径后重启。覆盖旧工具/API、原生操作、房屋、作品、园事、角色经验记忆查证、Dream 证据查证和普通工具授权、导出及配对恢复。使用 SQL/文件访问记录并核对授权结果、负向测试与触发器，区分一次性迁移和普通启动。
