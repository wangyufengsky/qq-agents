# Project Gaia 架构审计 · Psyche 与公共能力

状态：源码与测试审计。基线为 `a948adca37369cd37169e6c112bc7312c64c41e6`。本文列出可核对的代码路径和回归入口。覆盖来自测试源码，实际测试结果由 Genesis 验收记录提供。

## Psyche 的实际边界

| 领域             | 现有代码和行为                                                                                                                                                                                                                                  | Gaia 使用方式                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 主人格与会话     | [主人格](../../src/core/subject.mjs) 以 `@subject` 运行空闲检查；[会话生命周期](../../src/core/lifecycle.mjs) 和 [会话记录](../../src/core/session-records.mjs) 支持接续、退役及恢复；[身份存储](../../src/memory/identity.mjs) 保存角色 Self。 | 复用稳定 `agentId`，世界 Avatar 不持有模型会话。Phase IV 调用同一主人格。                                    |
| Memory Agent     | [功能代理选择](../../src/core/functional-agents.mjs) 与 [回忆](../../src/core/memory-recall.mjs) 按会话和授权查找，区分原查证回合与实际输入回合；[pilot 测试](../../test/memory-agent-pilot.test.mjs) 覆盖晚到、退役与重复交付。                | 复用证据呈现及回执语义，现有 QQ pilot 继续承担原场景。                                                       |
| Dream Agent      | [调度](../../src/dream/scheduler.mjs) 有每角色预算与忙碌检查；[运行](../../src/dream/runner.mjs)、[认知提交](../../src/dream/store.mjs) 和 [幻想故事](../../src/dream/story.mjs) 各自处理提交、失败及来源。                                     | 认知梦可消费已呈现的世界经历。幻想保持其来源，行动由角色另行提交。                                           |
| 长期及自我认知   | [Dream schema](../../src/dream/schema.mjs) 保存认知、证据、冲突关联、版本和影响；[身份存储](../../src/memory/identity.mjs) 还管理候选 Self 和版本。                                                                                             | 事件只提供回溯素材。认知解释与版本写入仍归 Psyche。                                                          |
| Reflection       | [主人格收件箱](../../src/core/subject-inbox.mjs) 验证提议引用的角色及场景；[梦境提交](../../src/dream/store.mjs) 有区分主观反思的分类逻辑。                                                                                                     | 从现有反思入口处理生活经历，无需独立反思调度。                                                               |
| Mood             | [心情开场](../../src/core/mood.mjs) 依最后一次角色记录、有效期及会话展示状态生成提示；[回归](../../test/mood-links.test.mjs) 覆盖日记、日志与导出。                                                                                             | 维持主体主动记录，世界可提供观察刺激。                                                                       |
| Intention        | [主体协调](../../src/core/subject.mjs) 管联系意图和目标交接；[收件箱](../../src/core/subject-inbox.mjs) 管提议、取舍和休息；[创作意愿](../../src/memory/creative-intentions.mjs) 管启发、采纳及修订。                                           | Phase IV 可沿用主体取舍语义，用世界行动引用闭环，独立于 QQ 投递或创作状态。                                  |
| Social Cognition | [人物卡](../../src/core/person-cards.mjs)、身份存储、认知表及 [留言板血缘回归](../../test/dream-board-lineage.test.mjs) 支持人物材料和明确的转述关系。                                                                                          | Phase V 用获准的共同经历为输入，主观关系由角色解释。                                                         |
| 事件             | [记忆库](../../src/memory/store.mjs) 的 `events` 按角色去重、带会话和观察时间；[OneBot](../../src/transport/onebot.mjs) 的 EventEmitter 是传输回调。                                                                                            | 世界持久事件单独建模。用最小读取接口供下阶段投影，避免把客观事件写成每个角色的聊天档案。                     |
| 调度             | [Runtime](../../src/core/runtime.mjs) 约每秒协调域内调度器；[任务调度](../../src/core/scheduler.mjs) 有预约、分发和回执；[会话到期](../../src/memory/conversation-due.mjs) 有持久索引。                                                         | 复用时钟注入、生命周期和可观测惯例。世界使用逻辑时钟与确定性到期规则，聊天任务仍走原派发。                   |
| 持久化           | [记忆库](../../src/memory/store.mjs) 用同步 SQLite、WAL 与短 `BEGIN IMMEDIATE` 事务；[导入](../../src/memory/migrate.mjs) 和 [导出](../../src/memory/export.mjs) 以角色为单位。                                                                 | Genesis 的独立世界存储复用 SQLite 配置与同步事务能力，直接打开世界文件；角色导出不隐式得到整库世界数据。     |
| 证据、因果血缘   | [记忆证据](../../src/memory/evidence.mjs) 冻结可引用材料；[梦境血缘](../../src/dream/lineage.mjs) 区分支持根，防止转述循环强化；[筛选器](../../src/dream/source-filter.mjs) 只把已支持的具体种类认作观察来源。                                  | 世界记录命令、规则及事件因果。Phase II/IV 在实际接收后显式登记权限、版本与世界根。                           |
| 并发             | [回合执行](../../src/core/turn-runner.mjs) 仅对主人格取得 `SubjectExecution`；[小窝社交](../../src/home/social-runtime.mjs) 共用该锁；梦有独立忙碌检查；[角色休息](../../src/core/role-rest.mjs) 可检查其他回合。                               | SQLite 裁决每条客观命令。Phase IV 新唤醒进入现有准入，明确与普通聊天及后台工作协调，现状无全局角色互斥承诺。 |
| 生命周期         | [进程生命周期](../../src/core/process-lifecycle.mjs)、Runtime 和会话记录各自负责资源、域组件和模型引用关闭及恢复。                                                                                                                              | 世界前台入口按自己的数据目录启动及关闭，复用资源释放惯例，并验证失败清理。                                   |

## 公共能力复用矩阵

| 能力                           | 分类     | 取舍                                                                                                                        |
| ------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------- |
| 稳定身份和旧会话接续           | 直接复用 | Phase II 绑定已知 `agentId`；Phase IV 原角色会话可更换。                                                                    |
| SQLite、事务与一致性备份       | 抽象收敛 | 两域共享能独立使用的低层事务函数和相关备份惯例。角色迁移不参与世界初始化。                                                  |
| 时间、工作调度与生命周期       | 适度扩展 | 沿用时间注入及启动关闭惯例；逻辑时钟、停止边界和确定性到期推进由世界实现。                                                  |
| 客观状态、规则、事件因果与回执 | 必须新增 | 现有活动和记忆事件按既有产品语义持久化。统一内核需要独立于 QQ 和模型的提交语义。                                            |
| 事件通知和接收证据             | 适度扩展 | Genesis 提供已提交事件顺序，Phase II/IV 使用读取位置与实际呈现回执。避免扩大全局内存事件广播。                              |
| 工具注册与配置                 | 直接复用 | Phase II 沿 [工具分发](../../src/core/runtime.mjs)、注册定义及目录接入。新行为按现有配置、默认值与错误码契约交付。          |
| 日志与可观测性                 | 适度扩展 | 复用 [诊断](../../src/core/diagnostics.mjs) 的稳定错误与结构字段约定。世界诊断展示状态版本、时钟、恢复与失败类别。          |
| 鉴权及领域授权                 | 适度扩展 | 管理鉴权沿用既有入口。Phase II 增加实体与空间的轻量授权，并保留披露及宿主工具独立判断。                                     |
| 前后端通信                     | 暂不处理 | 现有 [HTTP 管理入口](../../src/server.mjs) 和桌面客户端均有产品契约。Genesis 使用显式本地运行入口，后续用单一权威读取投影。 |
| 记忆搜索、梦境与主体调度替换   | 暂不处理 | 保留原行为并运行相应回归，后续按世界来源适配。                                                                              |

## 直接证据与待验证风险

- 花园已有 [读后归档](../../src/home/garden-console.mjs) 按角色世代及观察键保存 `garden.observation`，记录花园事件引用。梦境筛选没有将这个种类统一视为直接观察。世界接入应添加显式来源语义和实际呈现凭据，避免用 `action.confirmed` 冒名。
- 主人格准入在 QQ 未连时会检查既有 `offlineReview`。Phase IV 需要独立的世界唤醒入口；需验证准入不会扩大 QQ 发送、原回忆场景、语音或其他工具权限。
- 当前锁覆盖不同且现实回合可并发。若用所有模型操作覆盖世界时间，长轮次可能阻塞规则；若默认让世界通知直接启动新轮次，则可能抢占 QQ 或梦。分别用持久命令事务及现有角色准入覆盖。
- 两个数据库之间无法复用单库原子提交。桥接故障注入应覆盖世界已提交、主体未接收及已确认接收但归档尚未完成，使用稳定键恢复，不能把可能已呈现当作确认已呈现。
- 世界历史仅可从权威提交依据恢复。旧导出、私有场景或缺失版本不得生成推定见闻。角色接收后仍可使用原本授权的无关工具，按[主人格契约](../PERSONHOOD-CONTRACT.md) 对照验证。

Genesis 回归入口包括 [认知实验室](../../test/cognitive-lab.test.mjs)、[梦境隔离](../../test/dream-isolation.test.mjs)、[梦境调度](../../test/dream-scheduler.test.mjs)、[会话接续](../../test/session-continuity.test.mjs)、[创作意愿](../../test/creative-intention-turn.test.mjs)、[任务调度](../../test/scheduler.test.mjs) 和 [进程生命周期](../../test/process-lifecycle.test.mjs)。
