# Project Gaia · 五阶段交付记录

总目标、阶段验收与范围由[总体架构](project-gaia.md)和 [#456](https://github.com/wangyufengsky/qq-agents/issues/456) 跟踪。Genesis 基线为 5915579（[#454](https://github.com/wangyufengsky/qq-agents/pull/454)）。开发开始前在本地重跑全部 16 项 Genesis 测试，通过独立运行器核对时间、事件、故障恢复及在线备份。

| 阶段     | 实施依赖    | 交付及验收重点                                                      | 进度                                                                                                                                                                                                                      |
| -------- | ----------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| II 化身  | Genesis     | 活跃身份、局部观察、动作/占用、接收回执、备份一致切点、真实工具目录 | [#457](https://github.com/wangyufengsky/qq-agents/pull/457) 已合并，[五项 CI](https://github.com/wangyufengsky/qq-agents/actions/runs/46722106508) 通过                                                                   |
| III 栖居 | II          | 社区拓扑、旧资产与回执、逐域唯一写者、桌面与 Web 同源、棋局和留言板 | [#458](https://github.com/wangyufengsky/qq-agents/pull/458) 已合并，[五项 CI](https://github.com/wangyufengsky/qq-agents/actions/runs/46744699363) 通过                                                                   |
| IV 生活  | II–III      | 世界与主人格独立节奏、预算、意愿、已接收经历到回忆及梦境            | [#459](https://github.com/wangyufengsky/qq-agents/pull/459) 已合并，[五项 CI](https://github.com/wangyufengsky/qq-agents/actions/runs/46752099039) 通过                                                                   |
| V 社会   | III–IV      | 拜访、赠礼、协作、共享史、轻量规则、多角色可见性                    | [#460](https://github.com/wangyufengsky/qq-agents/pull/460) 已合并，[五项 CI](https://github.com/wangyufengsky/qq-agents/actions/runs/46758290631) 通过                                                                   |
| VI 创造  | II–V        | 固定版本扩展包、制作、公共建设、外部回执、可运行示例                | [#461](https://github.com/wangyufengsky/qq-agents/pull/461) 包含扩展、双客户端及重启验收；合并和检查记录见该 PR                                                                                                           |
| 集成验收 | 五个主要 PR | 实际存储/客户端/人格链上玫瑰场景，独立复核，最终 main 完整验证      | [五阶段验收](../history/gaia-harness.md)及[玫瑰闭环](../history/gaia-rose-acceptance.md)通过，合并提交的运行记录见 [main CI](https://github.com/wangyufengsky/qq-agents/actions/workflows/verify.yml?query=branch%3Amain) |

开发分工按接口隔离。领域实现负责事务、空间和行动，桥接实现负责工具目录和角色准入，经历适配核对实际呈现，迁移负责人负责单写与恢复。每阶段以源码与运行证据复核，前置接口稳定才进入依赖开发。每个主要 PR 的最新提交须通过 Windows 框架预检、三平台完整验证和 Docker 检查。角色工具、原生后端、桌面 UI、模型真实推理以及生产环境分别记录证据。

最终验收在隔离数据上，同时验证规则在无人时推进、不同客户端观察同一对象、角色可拒绝行动、重启后意愿和事实仍在、多人竞争最多一次成功。受控 Agent 的领域测试与真实模型参与分别报告。发布代码和物理迁移使用不同的切换步骤。
