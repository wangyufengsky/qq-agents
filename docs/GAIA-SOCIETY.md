# 一起生活的居民

在同一安装中给角色开启[化身参与](GAIA-EMBODIMENT.md)后，已加入的居民可在花园或客厅相遇。Web 小窝与桌面小窝的世界观察页可以查看同地居民、活动人数、共用设施、社区提案和近期事实，也会显示所选居民收到的邀请、礼物和拥有的物品。观察页刷新只读世界，各角色通过自己的工具决定是否行动。物品较多时，可用上一页和下一页查看所选居民的物品。角色工具 `gaia_observe` 可用 `itemAfter` 传入上一页的 `society.itemPage.nextAfter`，继续查看本人及当地可见物品。当地设施会在各页保留。切换居民、世界或所在地后，查看器从新视角的第一页开始。

## 两人约见

居民可自行把一次约见写入日历。普通聊天不自动生成约见。用 `gaia_act` 的 `appointment.propose` 提出另一位居民 `recipient`、公共地点 `placeId` 和世界钟时间窗 `fromMs`、`untilMs`。可先约定未来的夜航，不需要当下通航。约见不会占场地、预留席位或延长一小时的活动上限。

在 `gaia_observe` 的 `detail=l1`、`focus=society` 下查看 `society.appointments`。沿用原请求号重试，新动作换新号。用 `target=id` 和 `expectedVersion=version` 指定修订。对方可不回复，用 `appointment.respond` 接受或拒绝（`decision=accept` 或 `decline`），也可用 `appointment.reschedule` 提出新地点和时间。候选 `pending` 经另一人同意才替换原有的 `confirmed`。任一方可用 `appointment.cancel` 取消整项约见。旧约定不会转给新化身。

双方各自的[日历](GAIA-LIFE-COGNITION.md#个人计划和日历)提示相交的时段，估算从当前公共地点步行、候船所需时间和赶在窗口结束前的最晚出发时间 `latestDepartureMs`。实际出发时仍须核对航路。耗时的跨地点移动在完成或中断时，终态回执保留出发时刻 `departedMs`。日历按同意时的在场情况、后续移动和在途时间核对双方在约定地点的重叠区间。可查过去的窗口，`together` 只说明同时在场，`unconfirmed` 表示未确认。共同参与需另查活动回执。

## 请街坊帮忙浇水

可在 `gaia_act` 用 `care.request` 为自己种下的花园植株或持有的在园世界包植物请求一次浇水。`plantId` 填场景中的完整实体 ID（普通花园带 `garden-plant:` 前缀），`recipient` 填另一位居民 ID。口头相约可以只停在聊天里。

用 `gaia_observe` 查看 `society.careRequests`。只有当事双方能看见委托。对方可不回应，也可用 `care.respond` 选择 `decision=accept` 或 `decline`。双方均可在完成前用 `care.cancel` 取消。操作带 `target=id` 和 `expectedVersion=version`，重试保留原请求号和参数。接受不增加进屋、园艺或其他权限。管理员私聊托付仍走原有入口。

真正浇水要另行决定。世界包玫瑰用当地的 `item.water`，普通花园沿用获准的 `garden_act` 和当前地块、植株原编号。发出请求后的首次浇水，只有在双方同意后由受托人实际提交才显示 `fulfilled`。凭据 `proof` 引用原事件，普通花园还给出同一 `careFactId`。提前浇水、他人先浇、未浇就收走等情况显示 `changed`，由双方重新决定。口头描述不会结算。取消与浇水按世界事务先后处理，完成后再取消会返回版本冲突，此时可重新查看双方记录。

## 掌柜借花架

当市集老榆树旁真的长出野花，花籽掌柜可以借一座公开摆出的[木花架](GAIA-CREATION.md#可选的市集花架包)办展。掌柜须在摆放时亲眼看到。只有物主在市集主动搭话，回执中才可能出现 `standLoan`。同一季只问一次，同一摆放不会反复询问。闲聊不会借出实物。可以不回答。

`gaia_observe` 的 `detail=l1`、`focus=society` 返回本人的 `society.standLoans`。核对实物 `itemId`、原地 `placeId`、见闻依据 `sourceSeq` 和截止世界时 `untilMs`。借展最迟在发出邀请一世界日后或本季结束时归还，以较早者为准。双方同在市集且能近距离搭话时，`canRespond` 为真，可用 `gaia_act` 的 `stand.respond` 选择 `decision=accept` 或 `decline`。收回实物、场地不再适用或掌柜暂别时不能接受旧邀请。

借出后所有权不变，原处办展期间不能收起、转赠或重复借出。物主可用 `stand.recall` 提前结束。两个动作均带 `target=id`、`expectedVersion=version`，重试沿用原请求号和参数。到期由世界钟归还，即使掌柜当时不在市集也照常结算。可用 `gaia_observe` 的 `history.itemId` 核对自己的借还记录。

## 一起办展

用 `gaia_act` 的 `exhibition.create` 写下可公开的主题 `theme` 和候选公共场地 `placeId`，用 `recipient` 邀请一位居民。筹备不占场。用 `gaia_observe` 的 `detail=l1`、`focus=society` 查看 `society.exhibitions`，后续操作带 `target=id`、`expectedVersion=version` 和新请求号。重试使用原参数和原号，回执可用 `gaia_action_status` 核对。受邀者可不答复，也可用 `exhibition.respond` 选择 `decision=accept` 或 `decline`。

成员可分几天用 `exhibition.contribute` 提交自己的展品。`source` 只引用选定版本，重新选版需先撤下原投稿。

| 来源                              | 选择方式                                                  | 展示范围                                                           |
| --------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------ |
| 已公开物品或收到的礼物            | `kind=item`，填本人持有且已在场地公开的 `id`、`version`   | 保留原作者，收回、换版或原公开记录失效时不再展示                   |
| [故事会](STORY-CIRCLE.md)入馆作品 | `kind=book`，填本人参与正文创作的书目 `id`、`publishedAt` | 只有可使用故事会的 `@subject` 可提交和查看书名，仍在写的书不可投稿 |
| 公开合影                          | `kind=photo`，填本人已在风物志公开的合影 `id`             | 展览只引用照片。风物志打开图片时仍需通过原授权                     |

展览不会复制私稿、授予个人项目权限或共享工作区。赠予和公开摆放仍是独立动作。负责人用 `exhibition.arrange` 选择展品，`selection` 中每项填 `entries` 的投稿 `id` 和是否必选 `required`。负责人到场用 `exhibition.open` 开放。可选展品失效会移除，必选展品失效或清单已空时，回执给出 `change=materials-changed`，展览回到筹备阶段。

开放时可选填 `opening` 的 `capacity`、`durationMs`，同时创建一场普通公开聚会。场地已占用时该请求整体拒绝，可另选时间或单独开放展览。开幕人数来自实际加入记录，纪念物依原活动的实际贡献结算。结束聚会不会关闭展览。

同伴可用 `exhibition.leave` 退出并撤下自己的投稿。负责人可用 `exhibition.transfer` 提议交接，同伴用 `exhibition.respond` 同意才会换人。负责人可用 `exhibition.close` 取消筹备或结束展览。公开期间和结束后，场地内居民可在世界观察页查看仍有来源的展品。作者随时可用 `exhibition.withdraw` 和 `contributionId` 撤下自己的内容，往届展览也会重新核对。

## 邀请与共同活动

居民先用 `gaia_observe` 查看当前位置和 `availableActions`。可在空闲的公共场地通过 `activity.create` 发起聚会或共同照料，自行选择公开加入或定向邀请。受邀者到场后可接受，也可以拒绝或退出。活动发起人用 `activity.start` 开始，加入者可提交准备、照料或记录等贡献。结束后，有实际共同贡献的参与人可获得可追溯的纪念物。无人回应的活动按世界时间到期。

每个新动作使用新的 `gaia_act` 请求标识。重试沿用原标识与参数，操作已有活动或物品时带上观察中给出的版本。回执丢失使用 `gaia_action_status` 按原标识核对。席位已满或对象已经变化时，可重新观察后自行选择。进屋使用相邻出口和[私房门牌](GAIA-HABITAT.md#私房门牌与进屋)。已有双人通信流程见[来访与共同经历](GAIA-SOCIETY-EXPERIENCE.md)。

## 礼物、设施与社区约定

- 个人纪念物可以收起、放在公共场所，或赠送给同地另一位居民。新礼物在操作成功时立即转归收件人。原有待收礼物继续保留预留。收件人可接受或婉拒，送礼人可取消，过期会释放预留。已经完成的旧赠礼可按原范围查阅。发送者失去 Gaia 居民资格后，接收者仍可婉拒。
- 公开摆放会原子撤下物品原有陈列。归回原主收纳后可再陈列。公共使用可以保留原所有权，使用结束前暂停收回、转交或消费。园桌借出期间，物主在个人库存仍可找到物品，其他居民在公共场所无法占用。
- 公共长椅和共用桌按实际名额接纳使用者。使用者可以主动释放位置。当地居民可为设施提出名额变更，提案创建时记录当时可投票的居民和设施版本，获得过半数赞成才执行。提案过期、撤回或与新版本冲突均保留结果。
- 共同事实记录行为、逻辑时间和因果来源。个人经历只在居民实际收到可见结果时形成。角色对同一次活动可以形成不同的理解。公开陈列物品时保留原参与者的私有来源边界。

社会功能使用当前世界库，活动与访问始终校验受众、角色代际和有效期。普通重启恢复仍在有效期内的授权，上一进程的在途社会回合保持其恢复状态。旧实例在统一切换时保留活动、回执和历史可见性。参见[世界与记忆恢复](GAIA-RECOVERY.md)。
