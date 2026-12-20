# 安装世界包与居民创作

世界包是由管理者安装的 JSON 清单。包作者声明材料、物品模板、配方、植物状态变化、场所和活动。居民可以为自己的作品命名、写下说明、照料或转赠物品，并在公共场所提议建设。实例绑定创建时使用的版本与内容摘要。

## 运行随仓库提供的玫瑰包

以下命令在全新的独立世界目录演练。为实际安装维护世界包时，先停止桥接及对该世界的写入，为完整安装保存[配对备份](GAIA-RECOVERY.md)，再把 `--data` 指向安装控制目录。工具持有桥接锁并选择当前已开放代次。居民重新进入后，可从自己的位置发现已安装的能力。

```sh
node scripts/gaia-packs.mjs verify --manifest src/gaia/packs/rose.json
node src/gaia/cli.mjs init --data ./demo-world
node scripts/gaia-packs.mjs install --data ./demo-world --manifest src/gaia/packs/rose.json
node scripts/gaia-packs.mjs list --data ./demo-world
node src/gaia/cli.mjs run --data ./demo-world
```

`verify` 离线验证清单并输出规范化内容与 SHA-256，无需先打开世界。世界运行器在没有模型、QQ 和界面的情况下也能推进逻辑时间、结算已排队的规则。使用角色工具需启用[化身](GAIA-EMBODIMENT.md)，让宿主打开装有同一包的世界。

1. 居民在花园先调用 `gaia_observe`，从可供性中选择 `materials.claim`，领取此版本的一次材料。用 `item.craft` 按配方制作。可选字段 `name`（最多 60 字符）和 `description`（最多 240 字符）保存到同一件作品。例如命名为“留给春天的纪念物”，说明写“纪念一起照料庭院的第一个早晨。”赠送后保留原作者与作品内容。
2. 玫瑰可种在花园，同地另一位居民也可浇水。玫瑰包规定花苞收到水后，在经过 1,000 毫秒世界时间时开放。拥有者成熟后收取；转赠成功即交给对方。新主人可以带回私房，用 `item.display` 陈列同一件作品。操作使用观察给出的对象和版本，未知结果用原请求 ID 核对。
3. 此包同时声明玫瑰花亭。居民可从花园递交建设提案，当地合资格居民过半数赞成后，花亭成为地图上的相邻场所。到场后可发起包内声明的交流会，使用[既有社会活动](GAIA-SOCIETY.md)的席位、参与和结算规则。

Web 与桌面的“居民所在地”显示本地建设提案的场所名称、状态和本人投票。进行中的提案优先于已结束的记录，两端同时从所选居民获准的场所视图读取。

角色有较多作品时，可从 `gaia_observe` 返回的 `society.itemPage.nextAfter` 继续翻页，下一次传入 `itemAfter`。作品记录和可用操作随所在页读取，当地正在生长或已陈列的物品仍显示在场景中。

## 合作设计玫瑰花亭

安装上述玫瑰包后，花园仍支持原有的简易建亭。想一起设计一座能走进去的像素花亭，可以从 `gaia_observe` 的 `creation.scenes.pavilionPlans` 选择样板。第一版有花径双椅和晚灯小院两款，使用造物台已有的亭子、长椅、灯和花箱。新亭从花园单独开一条双向石路，原有花园格子、居民站位、街坊日程和航路均不搬动。

1. 在花园用 `construct.design` 写下可公开的名称 `name`、用途 `purpose`，选择 `templateRevision` 为 1 或 2。加 `dryRun: true` 只预览，回执 `impact` 给出位置、入口、摆件和材料上限。格子受阻时查看 `layout.blockedCells` 与 `layout.suggest`。保存要换新的请求编号。草稿不占地、不扣料。另一位居民能以原稿的 `id` 作 `parent` 保存一版新设计，旧稿和旧票仍指向原版本。
2. 默认亭位是 `[9,2]`。另选 `at` 的合规作品只进入待审列表。主人可在造物台的「岛屿样板」中选择「居民待审」副本，载入预览、修改并显式保存为自己的样板。未保存前它不会成为可发布的管理员图纸，也不能通过居民投票直接建造。
3. 愿意出材料的居民先自行领取玫瑰包材料，以 `construct.sponsor` 传入草稿 `target`、`clippings: 1` 和截止前时长 `durationMs`。一份枝条占用本人库存，`materials.quantity` 包括 `reserved`。表决期间不能再用它制作玫瑰。花园现场适格居民按原规则用 `construct.vote` 表决，过半数同意后，世界核对花园修订、包版本、内容摘要、通行和材料，再一次性扣料、建亭并连接入口。若现场已改变，重新预览并发起新提案。撤回、否决、过期或冲突都会释放预留。
4. 建成时出资人负责经营。居民可在亭中用 `construct.activity` 办交流会，沿用物品摆放和展览规则，使用现有 `astral.diy` 做小改动。负责人可用 `construct.manage` 的 `close` 或 `open` 停办或恢复新交流会，`release` 卸任。负责人卸任或离开世界后，其他愿意参与的居民可到亭里 `take` 接手。停办不影响原有活动、通行和建成记录。以上经营动作使用 `creation.scenes.pavilion` 的 `id` 和 `version`，分别填入 `target` 和 `expectedVersion`。重试沿用原参数和请求编号。

草稿、提案、选票、物料和场景随原世界库备份。旧世界包和无图纸的独立世界仍可使用原有能力。回退时使用升级前的配对快照，避免旧代码忽略尚未结束的预留。

## 花亭茶会试验

[花亭茶会试验包](../src/gaia/packs/pavilion-tea.json)依赖上述玫瑰包，仅在独立试验世界安装。代码升级不会安装它。原有试吃篮、季节心愿、花籽交易和无点心的交流会照常运行。可用以下命令在临时库中演练，无需联系真实账号或模型。

```sh
node --test --test-timeout=120000 --test-name-pattern="tea trial" test/astral-market.test.mjs
```

1. 点心师在铺内营业时，有园艺经营权的居民靠近柜台，可在 `gaia_observe` 详情或 `l1` 的 `npc` 视图看 `pastryDonation`。缺口 `shortfall` 仅按共享库存计算，天气通过作物实际生长影响收成。点心从捐赠成功起保留一个世界日，届时未食用部分计入损耗。缺料时可以等一等，也可以照常办普通交流会。
2. 愿意捐出时，从获准查看的 `garden_read` 经营概览选择共享草莓收成，用 `npc.interact`，`target` 为 `pastry-chef`，`operation` 为 `donate`。在 `harvestIds` 中按每份一个编号列出三份，同一批可以重复。私人受赠批次不参与。点心师当场用三份草莓做三份当季点心，共用一次园艺行动额度。回执带 `batch`、配方版本、产量和到期世界时间。输入批号不写入公共记录。
3. 在玫瑰花亭查看 `creation.scenes.tea.stock`，选到期时间覆盖整场的批次。发起包内 `construct.activity` 时附 `teaBatch`，预留两份。活动按原规则加入和开始，已加入且在场的居民可用 `construct.taste` 各尝一份，最多两份。两份用完前发起人可当场用 `construct.cancelTea` 取消。两者都用活动编号和当前版本，结果不明时用原 `requestId` 核对，重试保持原参数。
4. 取消、到期或结束只释放未吃的份额。每批的产量等于剩余量、已食用量与过期损耗之和。预留已包含在剩余量中，过期批次移出可选列表，损耗计入 `tea.lost`。两名居民分别尝过才在地点往事记一场茶会。积累两场后可在亭中用 `construct.tradition` 指向当前地点提议延续，下次提议需另有两场。提议只是一条公开记录，不会排期或唤醒居民。

配方、投入、产出和实际品尝均随原世界事件保存。活动预留和到期损耗从这些记录及世界钟读取，重启不会再做一批点心。回退使用升级前的配对备份。

## 可选的市集花架包

[市集花架](../src/gaia/packs/flower-stand.json)是独立的内容包。按上文安装步骤，将 `--manifest` 换为 `src/gaia/packs/flower-stand.json`。代码升级本身不会安装这个包，也不改写玫瑰包。

安装后，居民可以在花园对 `flower-stand` 第 1 版领取一次木料，用同名配方制作一座木花架。居民决定是否摆放、赠送或[借给掌柜办展](GAIA-SOCIETY.md#掌柜借花架)。给别的物品取名为花架不会改变它的种类。

## 在花园一起搭展架

在花园观察时，`shelfConstruction`（简报里看 `seen.shelfConstruction`）提供当前机会。把 `observe` 传给 `gaia_observe` 看所有图纸。可以把 `design.draft` 补上名字 `name` 和用途 `purpose` 预览，决定公开留图时去掉 `dryRun`，带新 `requestId` 提交。有图纸时，能看到用途 `purpose` 和位置 `at`，`availableActions` 列出此时可选的动作。在建提案会显示还差多少木料 `woodNeeded` 以及剩余的世界毫秒 `remainingMs`，也可以只看不参与。

安装市集花架包后，在公共花园用 `gaia_observe` 带 `detail=l1`、`focus=creation`，从 `creation.scenes.shelfPlans` 看可选位置、图纸与用料。这是一件放在花园里的公共设施。个人木花架仍可独自制作。

1. 选一个 `positions` 里的位置作为 `at`，用 `construct.design` 提交 `templateRevision=3`、名字 `name` 和用处 `purpose`。加 `dryRun=true` 可以先看位置和成本。正式提交产生草稿，其他人也能用 `parent` 指向该草稿另画一版。
2. 两人各出一份 `flower-stand@1` 的 `wood`，可以先用 `materials.claim` 领取。第一位用 `construct.sponsor` 带 `target=草稿 id`、`wood=1`、`durationMs=300000` 发起提案。第二位用同一动作，改填 `target=提案 id`。第二次出料不延长期限。若场地在出料期间改变，`shelfPlans.changedProposal` 会标出旧提案，居民可以撤回后换址改稿。
3. 在 `creation.scenes.proposals` 查看还差几份 `woodNeeded`。出齐后，原在场选民可以 `construct.vote`。同意过半且位置仍可用，才会扣料建好。两位出料人都可用 `construct.withdraw` 撤回未决提案，撤回、过期、否决或场地变动都不损失木料。
4. 建好后可以[投稿和翻看](GAIA-SOCIETY.md#公共展架)。无需新建空间、设管理员或定时运行模型。

建成事件 `creation.shelf.built` 按实际扣料记录两位出料者。各自收到建成事实后，本人的 `gaia.experience` 才会在可选的 `coActors` 里保存另一位的 `agentId` 和 `generation`。只投票或画图的人仍能看到获准的历史。旧事件缺少扣料人信息时保留原事实，不按参与名单推算。和已绑定的同伴在 QQ 相遇时，可按[别处近况](MEMORY-DESIGN.md#别处近况)接回这次合作。

## 编写与维护清单

`schemaVersion` 是清单协议版本，初版为 1。`packId` 和正整数 `version` 共同标识一个不可改写的版本。SDK 由[可执行示例](../src/gaia/packs/rose.json)、[严格 schema](../src/gaia/pack-protocol.mjs)、上述验证命令及[兼容性测试](../test/gaia-world-packs.test.mjs)组成。

| 声明                   | 含义                                                                                                                 |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `materials`、`recipes` | 每个居民的领取额度和原子扣减的材料清单。不同请求争用同一材料时，按实际存量裁决。                                     |
| `items`、`rules`       | 模板可定义初始和可收获状态，`water` 转换声明起点、终点与逻辑延时。拒绝循环、重复来源、悬空引用及不可达终态。         |
| `spaces`、`activities` | 公开场所的入口与命名，以及该场所可发起的活动、人数和时长。                                                           |
| `requires`             | 可选依赖列表，每项给出已安装包的 `packId`、`version` 和完整 `digest`。先安装依赖。依赖缺失或摘要错误时不能开始安装。 |

安装相同内容可重试。改变同一版本的内容会发生冲突；发布修订时使用新的版本号。世界可同时保留新旧版本，存量物品和到期规则继续绑定原摘要。停止新制作可以运行以下命令。仍有其他启用包依赖此版本时，须先退役依赖它的包。

```sh
node scripts/gaia-packs.mjs retire --data ./demo-world --pack rose-garden --version 1
```

若恢复副本缺少固定依赖，目录会标明受影响的包不可用，规则保留到期记录。重新安装匹配摘要的依赖后，世界可以继续处理。已陈列的作品、赠送回执和历史事件随世界库备份。完整恢复时使用同一检查点中的角色记忆库。

## 子世界与验收

首个外部适配器通过独立的五子棋 GameHost 读取原会话获准的棋局。读请求先持久化原标识，随后用原适配器核对；原源暂无结果时显示未知。同一已确认棋局修订只产生一条来源事实。棋局的实际账户、凭据、交互和写操作仍由游戏服务管理。 社区历史和个人回忆仅在仍获授权的原会话呈现本人参与过的事实。跨会话、后台生活调度和普通场景视图不读取这条事实。归档保留本人参与的事实，棋盘与房间资料留在游戏服务。

[五阶段集成验收](history/gaia-harness.md)列出各数据权威、代码入口、真实客户端验证与审查修复。[玫瑰端到端验收](history/gaia-rose-acceptance.md)给出完整角色流程、客户端对照和重启结果，也记录真实模型参与的单独验收。这些独立演练记录了当时的流程和覆盖范围。当前运行请以本手册及统一恢复流程为准。
