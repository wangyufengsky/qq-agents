# Project Gaia 统一栖居交付证据

迁移审计以 `b6d6570e3ccca00ac12b78cb6701db63a58d18a7` 为起点。本文记录经过隔离环境复验的工程证据。最终主线 SHA、各阶段 PR、托管 CI、发布及生产数据切换由维护者按实际结果登记。真实服务、角色账号和生产数据未用于下述验收。 审计和设计见 [#470](https://github.com/wangyufengsky/qq-agents/pull/470)，世界常驻与权限见 [#471](https://github.com/wangyufengsky/qq-agents/pull/471)，统一领域和迁移实现见 [#473](https://github.com/wangyufengsky/qq-agents/pull/473)，集成验收见 [#474](https://github.com/wangyufengsky/qq-agents/pull/474)。阶段合并 SHA、最新 CI 与部署签收见 [总追踪 #469](https://github.com/wangyufengsky/qq-agents/issues/469)。

## 实施与审查

发行复查修正了镜像对已退役布局脚本的引用，并在容器内运行统一迁移命令的 `inventory`。同批本地专项验证覆盖离线运行器与首次初始化中断后重试，46 项通过且无跳过。容器复验结果以最新提交的 [托管检查](https://github.com/wangyufengsky/qq-agents/pull/474/checks) 为准。

| 项  | 验收内容                                                                                                     | 对应实现或证据                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 审计原生与旧库的资产、时钟、布局权威与运行入口，逐域查到旧写入器和资源源头                                   | [迁移与发布步骤](../MIGRATION.md)、[栖居权威](../GAIA-HABITAT.md)、`src/gaia/migration-inventory.mjs`                              |
| 2   | 取消世界全局开关。零居民与角色离线时宿主仍打开持久世界，组员加入、行动权限、休息和自主检查各自裁决           | `src/gaia/host.mjs`、`src/gaia/membership.mjs`、`test/gaia-host-lifecycle.test.mjs`                                                |
| 3   | 旧配置兼容在迁移边界解析，原显式授权按相同身份保留。旧版关闭的世界以空居民名单迁入，未知或已关闭权限继续关闭 | `src/core/config.mjs`、`src/gaia/generation.mjs`、`test/gaia-unification-acceptance.test.mjs`                                      |
| 4   | U2 使用世界已接纳的时间推进园地生态，处理暂停、离线、重启和有限批次。旧作物和世界包植物保留各自作物参数      | [花园](../GAIA-HABITAT-GARDEN.md)、`src/gaia/kernel.mjs`、`src/gaia/ecology-import.mjs`                                            |
| 5   | U3 核对库存、余额、市场、制作、赠礼、使用占用、借还和原所有者。旧承诺仍由原回执确认                          | `src/gaia/property-reconcile.mjs`、`src/gaia/property-garden-actions.mjs`                                                          |
| 6   | U4 核对冻结点布局、房间代际、小册、留言、真实交流和来访，保留作品修订、已读范围及已撤回状态                  | `src/gaia/habitat-layout-import.mjs`、`src/gaia/habitat-room-import.mjs`、`src/gaia/habitat-social-import.mjs`                     |
| 7   | U5 区分原始事实、已送达的个人经历、梦境来源和长期意愿。源撤回后再核验读权，普通启动不回放旧历史              | [与 Psyche 的边界](../GAIA-LIFE-COGNITION.md)、`src/gaia/garden-history.mjs`、`src/gaia/experience.mjs`                            |
| 8   | U6 冻结源数据库、配置及资源，以绑定安装、世界和批次的持久记录划分阶段。对账拒绝同总数但不同对象              | `src/gaia/migration-snapshot.mjs`、`src/gaia/migration-reconcile.mjs`                                                              |
| 9   | U6 只退役候选的旧表，已验证资源与原源漂移检查完成后发布。在独立探活通过后才显式开写                          | `src/gaia/migration-retire.mjs`、`src/gaia/migration-cutover.mjs`                                                                  |
| 10  | 早期真实园艺格式兼容，并用历史版本对同一原库副本执行原升级作独立对照                                         | `test/gaia-legacy-garden-formats.test.mjs`、`src/gaia/legacy-garden-history.mjs`                                                   |
| 11  | 公共布局冻结相位覆盖旧权威、原 Gaia 已接管、写入中断和回退中断。选源过程只读                                 | `test/gaia-unification-snapshot.test.mjs`、`src/gaia/migration-inventory.mjs`                                                      |
| 12  | 离线盘点、断点迁移、部分退役、重复执行、配置漂移、权限冻结及资源损毁有拒绝和继续证据                         | `test/gaia-unification-snapshot.test.mjs`、`test/gaia-world-resource-links.test.mjs`                                               |
| 13  | 旧来访撤销后，房间布局读取与世界入门均按同一已撤销授权处理。动作成功后才记准入证明                           | `test/gaia-habitat-visit.test.mjs`、`test/home-social-concurrency.test.mjs`                                                        |
| 14  | 公开加入与接受邀请争用同一个活动的最后一席。旧园桌 Web 与桌面争用同一份资源，跨端能查原回执                  | `test/gaia-society.test.mjs`、`test/garden-table-scenes.test.mjs`                                                                  |
| 15  | 实际旧植株跨切换成熟、收获、制成压花、送达和在受赠者私房陈列。同一旧意愿匹配新的成熟事实                     | `test/fixtures/gaia-u7-role-flow.mjs`                                                                                              |
| 16  | 数据封存后真实进程启动、退出并重启。Chromium 验证住户陈列、已送达提示及客厅编辑刷新                          | `test/gaia-unification-acceptance.test.mjs`、`test/fixtures/gaia-u7-browser.mjs`                                                   |
| 17  | 普通启动的 SQL 与文件操作追踪，覆盖旧表、SQLite `ATTACH`、原路径及重命名后的封存路径                         | `test/fixtures/gaia-u7-retired-access.mjs`                                                                                         |
| 18  | 发行审查核对命令入口、停用的产品回落、旧表初始化器、配置示例、管理台、备份与独立运行器                       | `package.json`、`src/main.mjs`、`scripts/gaia-unification.mjs`、`examples/config.example.json`、[本机运维](../LOCAL-OPERATIONS.md) |
| 19  | 运行与恢复分别记录实际选中的世界、构建 SHA、暂停水位和未确认投递。开放写入后按前向修复或保留新增量的演练处理 | [世界与记忆恢复](../GAIA-RECOVERY.md)、[迁移指南](../MIGRATION.md)                                                                 |
| 20  | 本机专项、仓库完整验证、各平台托管 CI、最终合并和生产复查按各自真实凭证签收                                  | [仓库验证工作流](../../.github/workflows/verify.yml)。最终工程和生产结果待维护者登记                                               |

U0 由各专项分开查验。领域规则确认来自实际调用链，数据盘点从 SQLite 字段、索引、操作回执和资源旁车追到写入入口，回退评审覆盖布局中断的不同权威相位。独立验收复现了开写意图写入后跳过校验、切换选择记录缺失后可能回落、普通启动回查两张退休布局标记、未开园房间读取落入旧陈列查询，以及拒绝移动提前留下准入证明。对应复验覆盖源配置和候选配置分别发生漂移、缺失选择记录、禁止重发的在途状态和已撤销的房门。配置及数据核对以冻结副本为准。

## 六组场景

| 场景             | 已复验证据                                                                                                                                                                                                                                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 一个世界         | 真实旧装中兼有未启用 Gaia 和已配对两种起点。前者迁入后 Web 和桌面均见空名单，后者核对原代际、原世界 ID 和三位参与者。移走切换选择标记时启动受阻，源路径仍封存。                                                                                                                                                   |
| 一株花的一生     | 旧源码由一名居民种植、另一名居民浇水和施肥，留存生长中向日葵，用原地块和植株 ID 继续结算。成熟命中原长期意愿，按原角色和请求号重试浇水返回相同结果。旧工具入口继续收获、制作并送达。收件人在确认礼物后独立从 Memory 和 Dream 取证，私房陈列重启后仍含同一植株出处。另保留迁后世界包玫瑰的种养、采收和赠礼。       |
| 一扇门和一个名额 | 保留仍有效的旧授权，来访成功前后核对原门与权限。撤销后旧接口与原生入口拒绝；公开加入和接受邀请竞争同一容量。独立线程争最后一席及同一园桌最后一份，在定向用例中验证共享裁决。                                                                                                                                      |
| 一次失败也能搬完 | 旧配置漂移拒绝发布，候选配置漂移拒绝开写，缺失选择记录拒绝启动，有明确在途引用的资源双件缺失拒绝快照。恢复文件可完成切换，原请求仍是唯一的 `unknown`，消息编号为空。断点测试还验证按原批次接续并保留源库。                                                                                                        |
| 旧小窝退役       | 候选已退役原表和旧资源目录，旧路径重命名封存。两个普通主进程经过真实 Web 和桌面接口，无旧表或旧路径访问。Chromium 读取迁移的礼物和居民，真实保存客厅修改后刷新。                                                                                                                                                  |
| 多个居民继续生活 | 三名合成居民通过真实工具互相照料玫瑰，争用最后一席并参与协作。Life 保留已用预算、持久休息和待处理机会，重启后仍按原世界、原机会及受众范围呈现。确认接收后才记经历，消费积压时队列仍有上限，QQ 发送为零。见 `test/gaia-consolidation-life.test.mjs`。同一迁后植株故事的 Memory、Dream 和意愿另由真实旧装专项查证。 |

## 对账矩阵

| 旧对象和行为                    | 新权威及核对粒度                                                                                                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 居民、房间、客厅和走廊          | Gaia 住户代际、按权威来源选出的场景布局、房间作品与运行时回执。核对每个对象 ID、所有者、访问条件、布局和内容修订。                                                       |
| 植株、库存、余额和交易          | Gaia 生态、产权、资产及操作账本。对每个地块、植株阶段、批次 ID 和数量、余额、库存、购买及动作回执验值。                                                                  |
| 赠礼、陈列与原有借物            | 核对单件归属、可用状态、活动借用、原槽位、原作者、来源和送达回执。新发礼物由收件人即时获得；旧待收礼物可按原规则处理，不重新发送。                                       |
| 便笺、留言板、接龙和小册        | 按原内容 ID、父子关系、已读水位、版次、受众、署名和撤回墓碑核对。已清除正文保持原可见结果。                                                                              |
| 来访、交流、旧园桌和居民活动    | 核对双方代际、有效期、当前范围、在途派发和消息读位。活动 ID、贡献、人数或配额及状态仍按各原玩法结算。                                                                    |
| 旧历史、Psyche 来源、照片及附件 | 保留原请求号、档案事实、世界序号与来源约束。迁入旧事实不分配实时序号；世界照片迁到新资源路径保留 ID 和保护并集。已送达历史允许只留下事实，仍声明可用的持久附件必须存在。 |

### 早期版本的独立对照

`v0.5.10`（`1542590b58647d5d84ef63df0574d5aa88abbd9b`）的旧收获表无 `plant_id` 和 `harvest_meta`。以原源码种、浇、收、再种生成的真实批次保持原 ID，未记录字段仍为 `NULL`。引入气候前的主线 `d4aee842bdb217161600a1e485e1c11e28cb82b8` 也运行原源码。对同一旧库副本以真实 `v0.5.10` 的构造流程升级作证，逐字段匹配 1 条中性天气、1 条园志覆盖线、2 条植株档案与 7 条旧事实。旧园钟、在途生长、5 条动作回执及角色代际保留。后续天气种子稳定生成；旧事实没有新的实时序号。删除新版库的天气种子、或改写候选初始天气后，对账拒绝。测试校验原 SQLite 主文件摘要无变化。

## 复验

按贡献指南安装依赖。历史检出目录只存历史源码和依赖。以下命令使用临时合成数据库，`GAIA_UNIFICATION_TEST_BROWSER=1` 需要可用 Chromium。专用 CI 以与此相同的方式显式指定固定版本。实际选择的 Chromium 也可通过 `QQ_SCREENSHOT_BROWSER` 指定。

```sh
GAIA_UNIFICATION_TEST_BASELINE="$BASELINE_B6D6570" \
GAIA_UNIFICATION_TEST_BROWSER=1 \
node --test --test-timeout=120000 \
  test/gaia-unification-acceptance.test.mjs test/gaia-world-resource-links.test.mjs

GAIA_GARDEN_LEGACY_RELEASE="$BASELINE_V0510" \
GAIA_GARDEN_PREWEATHER="$BASELINE_D4AEE842" \
node --test --test-timeout=120000 \
  test/gaia-legacy-garden-formats.test.mjs test/gaia-unification-snapshot.test.mjs

node --test --test-timeout=120000 test/gaia-consolidation-life.test.mjs test/gaia-rose.test.mjs
```

冻结实现 `fae81bf0` 与 U7 验收提交 `7695d6d3` 的组合在本机通过 17 项专项，0 项跳过。两类旧装都经真实进程启动与重启，配对旧装另经 Chromium 验证。两个早期版本独立对账，回执权限、资源和快照负向也通过。

在本机整合检查点 `ee0f9777` 上，带真实浏览器的旧装切换、资源及创作场景专项共 7 项通过，0 项跳过。更早格式增量 `d5821a26` 的真实旧装及快照专项 11 项通过，0 项跳过。两组使用真实运行代码、临时 SQLite 和受控时钟。U7 还打开了实际 Chromium。工具确认通过受控输入模拟，模型选择、长时间自然生活的质量及真实 QQ 状态不在这两组证据范围。七日真实生活观察另按明确预算和参与许可运行。

本机全量验证在验收提交 `165a02c2` 通过，3,842 项通过，6 项按平台或既有开关跳过。验收相关的四种旧格式均已运行。接入实现 PR 的活动对账计数后，迁移、真实客户端、三居民、玫瑰和资源专项共 22 项通过，0 项跳过。

2026 年 12 月 2 日在隔离数据目录使用实际 Electron 45.3 系列与 Chromium，共 5 项通过，0 项跳过。Electron 覆盖聚焦面板 IPC、实际收获和命名园桌菜、从旧九格打开原日期花卡。Chromium 覆盖操作界面、分享 PNG 和朝颜晨昏花卡。指定本机 Electron 可执行文件后可复验。

```sh
QQ_TEST_ELECTRON="$ELECTRON_BINARY" \
node --test --test-timeout=120000 test/garden-sharing.browser.mjs
```

封闭候选的配置专项通过 43 项，0 项跳过，包含两种早期真实格式。合成外置配置分别以旧开关打开和关闭完成迁移、退役、发布和开放。快照配置逐字节保留，候选沿用 ConfigStore 解析及等时段修复，同步保留有效角色权限和额度；合法但偏离快照的候选配置阻止发布，非法配置阻止开放和只读探活。

最终实现 `ed169f5f` 增加入库路径复查。独立棋局、原生会话及语义索引目录继续绑定安装根，103 项通过。社交恢复和输入状态预检两类 CLI 均在开放代次选定相应的数据库与资源，23 项通过。手动启动的桌面客户端从代次指针发现有效端口，端口回归 3 项通过。接入候选策略修复后，真实历史源码、迁移资源与 Chromium 专项通过 18 项，0 项跳过。

## 部署签收

最终 GitHub 校验、合并版本、生产停写和实际世界切换分别由维护者据实登记。上述受控验收没有连接真实 QQ 或模型。

开放写入前按[迁移指南](../MIGRATION.md)保留源及切点，完成校验后由维护者显式公开新世代。开放后先保全新增活动、作品、已读和投递台账，再前向修复或按[恢复指南](../GAIA-RECOVERY.md)恢复增量。旧数据库、资源和运行代码在离线留存策略下处置。
