# Project Gaia · 统一小窝实施记录

项目目标为 Complete Project Gaia Unification — One World, One Reality。总追踪见 [Issue #469](https://github.com/wangyufengsky/qq-agents/issues/469)。起点为 [b6d6570](https://github.com/wangyufengsky/qq-agents/commit/b6d6570e3ccca00ac12b78cb6701db63a58d18a7)。本轮承接 [Gaia 纲领](gaia-manifesto-v0.2.md)、[六阶段设计](project-gaia.md)、[Psyche 设计](project-psyche-autonomy.md)与[六阶段收敛验收](../history/gaia-consolidation.md)。保护[主人格的经历连续性](../PERSONHOOD-CONTRACT.md)和[桌面实际在场及会话契约](../DESKTOP-HOME-CONTRACT.md)。

## 设计与决策

| 设计                                                | 对应实现与验证                                                                 |
| --------------------------------------------------- | ------------------------------------------------------------------------------ |
| [领域模型和行为矩阵](gaia-unification-domains.md)   | U1–U4 的稳定身份、参与资格、生态时钟、命令和事务；旧玩法及各类客户端的实际入口 |
| [数据、配置与资源映射](gaia-unification-data.md)    | U1、U4、U6 的身份/资产/媒体逐项对账、历史 schema、公共布局中断相位及权限转换   |
| [历史、经历与认知引用](gaia-unification-history.md) | U5 的旧标识、回执、代际、Life 水位与未确认提交；撤回后的历史访问               |
| [正式切换与退役](gaia-unification-cutover.md)       | U6–U7 的进程、工具、备份、托管更新、禁止开写、断电恢复和双端负向验收           |

维护者已决定统一新礼物为**立即送达**。新购买、制作或转赠的礼物在成功事务中直接归收件人。升级前已经处于待收的 Gaia 礼物继续按原有接受、拒绝、取消及到期规则处理。历史直送和已结算状态保持原结果。原房间中已被改写或撤回而没有留存的正文无法补回；保留原有修订、来源证明和访问边界。留言板的隐藏记录仍按原管理权限解释。

## 交付进度

| 阶段          | 实现与复验证据                                                                                                                                                                                                                                                                                     |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U0 架构审计   | 三个专项追踪源代码并交叉复核。四份设计、基线和维护者决策见 [#470](https://github.com/wangyufengsky/qq-agents/pull/470) 与上文。                                                                                                                                                                    |
| U1 常驻世界   | [#471](https://github.com/wangyufengsky/qq-agents/pull/471) 分离世界常驻、参与和现有授权。通过零居民、QQ 离线、重启、世界丢失与管理界面复验。                                                                                                                                                      |
| U2 统一生态   | [#473](https://github.com/wangyufengsky/qq-agents/pull/473) 用世界逻辑时间驱动旧园地和世界包作物。故障复验覆盖休眠、离线、回拨、积压及跨切换成熟。                                                                                                                                                 |
| U3 统一财产   | 单件财产、收获批次、市场、赠礼、借用和陈列按同一世界记录裁决。按原所有者和单件/批次对账，并核对旧请求号重试。                                                                                                                                                                                      |
| U4 统一栖居   | 私房、公共布局、房间照片、来访、留言、小册和活动落到世界库。两个真实客户端读取相同状态，同一扇门的撤权和最后一席的争用有负向证据。                                                                                                                                                                 |
| U5 统一历史   | 保留事实根、回执、已读与个人经历的来源，Life 恢复已消费进度和可继续的机会。移入的旧档案不变成新生活。                                                                                                                                                                                              |
| U6 迁移与退役 | 冻结源、配对快照、候选导入、逐项对账、退役、发布和开放由一组持久状态协调。两种完整旧装与两种更早的园艺格式使用真实历史代码复验。正式操作见 [迁移指南](../MIGRATION.md)。                                                                                                                           |
| U7 集成验收   | [#474](https://github.com/wangyufengsky/qq-agents/pull/474) 的[交付证据](../history/gaia-unification.md)记录真实 Chromium、旧源封存后的 SQL/文件访问、两名旧居民的一株花与三名居民的受控续接。最新跨平台 CI、合并 SHA 与生产签收见 [#469](https://github.com/wangyufengsky/qq-agents/issues/469)。 |

本次先在库外独立工作树开发并审查，运行行为变化在集成分支汇合后统一发布。正式生产切换以前，应有可解释的差异清单、可恢复的切点及实际进程版本证据。

## 基线复验

在上述基线的临时实例中，用真实 SQLite 及受控后端执行以下九个文件，47 项全部通过。历史九宫格照片用例使用隔离浏览器配置；受限环境中 Chromium 启动失败，允许启动浏览器后按原命令重跑通过。这里只记录迁移前基线。

```sh
node --test --test-timeout=120000 \
  test/gaia-host-lifecycle.test.mjs test/gaia-membership.test.mjs \
  test/gaia-checkpoint.test.mjs test/gaia-habitat-layout.test.mjs \
  test/gaia-habitat-garden.test.mjs test/gaia-consolidation-life.test.mjs \
  test/gaia-rose.test.mjs test/gaia-society-revocation.test.mjs \
  test/garden-memory-events.test.mjs
```

四个设计把非作者复核发现的交接问题落到实际接口：候选启动在构造器前拦住写入，单一开放标记对托管恢复生效；旧来访重启中断和灾备撤权分开处理；切点布局只读选源；未实际保存的私房历史、留言撤回和派生认知分别按原证据对待。分阶段实现及合并状态见上面的链接和总追踪。

## 阶段审查记录

[U0 设计 PR #470](https://github.com/wangyufengsky/qq-agents/pull/470) 包括四项详细设计与基线。该分支完整验证中 3781 项通过，6 项按运行条件跳过。首次三份完整套件并发时，四个子进程与浏览器相关用例超时；单独复测涉及的三个文件 47 项通过，再单独运行完整验证通过。该段仅记录 U0 时的复验，后续实测见交付证据。
