# Project Gaia 五阶段集成验收

Genesis 从独立 SQLite 世界起步。后续五阶段把客观世界、居民行动、原有小窝和 Psyche 主人格接入同一条可追溯的经历链。各阶段 PR 见[交付表](../plans/gaia-delivery.md)，可复现操作见[化身](../GAIA-EMBODIMENT.md)、[栖居](../GAIA-HABITAT.md)、[生活](../GAIA-LIFE.md)、[社会](../GAIA-SOCIETY.md)和[创造](../GAIA-CREATION.md)。

| 审查对象       | 权威和入口                                                                                                                                                   | 主要回归                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| 世界时间与化身 | `src/gaia/kernel.mjs`、`world-rules.mjs` 和 `embodiment.mjs` 在事务内结算、更新位置、版本和回执。角色凭当前在场身份操作。                                    | `gaia-genesis`、`gaia-embodiment`、`gaia-domain-review`、`gaia-tools`                                             |
| 栖居和迁移     | 公共布局可以从旧存储切换至世界库并逆向迁回。私房作品、园艺账本、来访授权、留言和棋局由各自现有服务负责。宿主和客户端读取同一场所投影。                       | `gaia-habitat-layout`、`gaia-habitat-visit`、`gaia-habitat-garden`、`gaia-habitat-routes`、`gaia-habitat-clients` |
| 生活和认知     | `src/gaia/life.mjs` 维护有界机会队列，`src/core/subject.mjs` 仲裁主人格机会。`src/gaia/experience.mjs` 在角色实际接收后归档，记忆、意愿和梦境复用原 Psyche。 | `gaia-life-admission`、`gaia-life-events`、`gaia-experience`、`gaia-cognition`                                    |
| 社会交互       | `src/gaia/society.mjs` 保存活动、容量、物品转移、投票和共同事实。私房拜访接入原社交许可。确认了同一事实的居民可分别作出自己的解释。                          | `gaia-society`、`gaia-society-integration`、`gaia-society-experience`、`gaia-society-revocation`                  |
| 居民创作与扩展 | `pack-registry.mjs` 固定版本和摘要，`world-packs.mjs` 执行配方与规则，`creation-scene.mjs` 接受居民共建，`subworld-game.mjs` 从原棋局确认只读事实。          | `gaia-world-packs`、`gaia-pack-cli`、`gaia-creation-scenes`、`gaia-subworld-game`                                 |
| 最终闭环       | 两名居民、同一株玫瑰、实际记忆和梦境工具、世界唤醒、赠礼与陈列、双客户端和重启。备份工具把世界与主记忆库固定在匹配的检查点。                                 | `gaia-rose`、`gaia-checkpoint`，步骤见[玫瑰验收](gaia-rose-acceptance.md)                                         |

表中测试位于 `test/<名称>.test.mjs`。在已安装依赖的检出目录可运行：

```sh
node --test --test-timeout=120000 "test/gaia-*.test.mjs"
npm run verify
```

## 在隔离环境实际运行的部分

- 在干净源码副本上只安装生产依赖，生成带提交标识的框架构建，启动世界 CLI，校验和安装玫瑰包，关闭并重新打开同一 SQLite 世界，隔离控制台返回预期运行模式。
- 在 macOS 上启动项目固定的 Electron 45.3.0 及一次性资料目录，从小门打开“居民所在地”。原生 preload 和资源协议读到的已命名植株与 Web 鉴权接口返回相同实体 ID。此检查不需要桌面观察授权、模型凭据或真实 QQ。
- Chromium 测试执行管理界面的场所与社会投影。确定性用例使用真实 SQLite、子进程 CLI 与 HTTP，模型行为在这些用例中由受控角色选择。另一次 GPT‑6.2 Sol 自主行动使用实际工具协议和本地模型中继，见玫瑰验收记录。

## 独立审查的修复

公开摆放纪念物曾暴露其私有源事件，发送人移出化身名单也可能遗留可接受的礼物。现在历史引用按受众裁剪，赠与提交会重新核对资格。居民已经亲眼见证的普通公共活动可在离场后回忆；首次呈现仍要求在场，外部棋局的具体参与事实保留来源会话检查。对明确尚未提交的生活机会，预算与机会均会释放，来源不明的提交保留原请求。

到期扩展规则曾由宿主在原生世界推进后单独结算，独立 CLI 与已报告的水位可能不同。统一队列现在处理同一时间的世界事件。33 个同时到期的实例超过单批上限时，运行器持续报告积压；重开后用原请求即可继续。受控故障还验证了扩展规则出错时，同批原生事件与水位一起回滚。

合并前还复核了真实 QQ 入站的去抖窗口、赠送者失去资格后的接收选项、作品往返转手后的私房陈列，以及 Web 与桌面查看器中的邀请、赠礼和公共建设。相应回归覆盖模型提交前收到新消息时归还预算，作品转手后须由新主人显式陈列，以及近期结束的提案不会挤掉当前待表决的场所。

## 验收边界

旧资产迁移和回退在合成旧库及隔离部署上演练。游戏接入使用现有独立棋局服务与模拟 QQ 传输，只读适配不授予宿主或游戏的新写权限。世界包首版提供有限声明式规则、配方、场所和活动。长期自然形成何种关系、文化与情绪，仍取决于实际居民的选择和长期运行。
