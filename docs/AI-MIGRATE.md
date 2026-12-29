# 让 AI 助手升级并迁移到 LLBot + Milky

把下面一段复制给能操作部署机器的 AI 助手。适用于已有 QQ Agents、希望从 NapCat 或其他 OneBot 11 切换的用户。只升级框架看 [AI 更新手册](AI-UPDATE.md)，首次安装看 [AI 安装手册](AI-INSTALL.md)。

```text
请按 https://github.com/wangyufengsky/qq-agents 的最新正式版 docs/AI-MIGRATE.md 帮我升级并迁移到 LLBot + Milky。先核实实际部署、兼容性和备份，确认维护窗口和试点账号。保留角色、登录资料、记忆、权限和暂停偏好，逐号迁移，核验一只再继续。扫码、不可确定的旧记录、可选 Satori 权限和恢复发言先问我。不要试发或补发。
```

## 先确认这台机器需要做什么

- 在[正式发布页](https://github.com/wangyufengsky/qq-agents/releases/latest)确定版本，核对标签对应的完整提交，在该版本目录读取本手册和关联文档。目标若早于当前提交、有未合并定制或部署来源不清，先说明差异。不要让旧工作目录里的说明覆盖目标版流程。
- 按[更新手册第 1 至 2.5 步](AI-UPDATE.md#第-1-步确认现有部署)确认实际代码、控制数据根、当前世界、启动方式和能力变化。列出每个角色原来的 `agentId`、`connectionId`、后端、网关、启用状态、暂停范围和未确认投递，账号只在本机核对。已用 Milky 的只验收，没绑定 QQ 的保持原状。多账号先让用户选一个试点。
- **版本更新和账号迁移分开。** 管理台「备份并升级」只更新框架。需要切换时使用下文的逐号流程。已在目标版本的部署跳过重复升级。全程不用 `setup init`、`setup live` 或重设角色。私有文件、密钥、扫码链接、聊天内容和原始日志不贴进对话或 GitHub。

## 准备网关与回退资料

1. 按[安装手册第 3 步](AI-INSTALL.md#第-3-步准备-qq-网关)准备 LLBot 管理器、NTQQ 与 Milky 插件。此时只准备实例、端口和接口密钥，**不要在旧网关还挂着账号时登录新实例**。暂不启用 Satori。每只使用独立的 Milky 令牌变量，登录 Auth Token 仅保存在 LLBot。
2. 先确认停机范围。升级框架和离线应用输入起点都要停整个桥接，所有角色会暂时中断。网关切换本身一次只改一条连接。按[更新手册第 3 至 5 步](AI-UPDATE.md#第-3-步更新前检查确认停机)排空回合、正常停机、验证成套备份并准备目标版。备份含当前世界、配置、数据库、投递账本、媒体和部署记录。保留旧网关启动登记和登录目录。
3. 按更新手册第 6 步在原数据目录完成框架升级，保持全局暂停，确认进程、数据库、原连接和后端。若程序已经完成升级且运行正常，先用一致备份演练，只有正式写入基线时才需要另约全局停机窗口。新接口密钥由用户在实际安装的控制根上用隐藏提示保存。例如 `DATA` 指向该根时，在目标源码目录运行 `npm run setup -- secret QQ_AGENTS_MILKY_A --data "$DATA"`。Docker 用[容器内的命令](AI-INSTALL.md#只执行一次初始化)中的 `secret` 一行，切勿重新初始化。也可由原部署环境注入同名变量，进程环境值优先。桥接在启动时载入密钥，切换前安排好这次重启。不要把密钥值传给命令行参数。
4. 先在升级后的一致副本演练下节。旧库需要升级时用独立副本，隔离端口和网络，不启动真实连接。正式操作前再次核对备份和当前状态。多只共用管理器时不要重启整套 LLBot。

## 每次只迁移一个账号

### 1. 生成只读清单

在私有目录新建 `route.json`。`connectionId` 用原连接 ID，地址是目标实例的 Milky HTTP 根地址，`tokenEnv` 只填新变量名。以下是虚构示例。

```json
{
  "connectionId": "qq-a",
  "httpUrl": "http://127.0.0.1:3010",
  "tokenEnv": "QQ_AGENTS_MILKY_A"
}
```

只在确认隔离内网后才可加 `"allowPrivateNetwork": true`，例如同一受信 Docker 网络中的 `http://llbot:3010`。不会继承旧网关的内网许可。不要传账号、角色、密钥值、WebSocket、Satori、启用或权限字段。

`DATA` 是当前操作的控制根目录，演练指向副本，正式执行指向现用安装。`ROUTE` 指向上面的文件，`PLAN` 是尚未创建的私有文件。每次预览用新路径。命令在目标源码目录执行，PowerShell 可使用同名变量。

```sh
node scripts/input-state-preflight.mjs preview --data "$DATA" --milky "$ROUTE" --manifest "$PLAN"
```

助手在本机读取清单，只报告摘要。逐项核对 `scopes` 中的来源与目标、私聊好友关系、未处理输入、历史缺口、待唤醒、草稿、在途和未知投递。不能把 `pending`、`unknown` 当作已送达或改编号重发。预检不登录、不切换、不改库。使用自定义外部配置文件时，先核对预检实际选择的配置与运行配置相同，不匹配就停止。

### 2. 仅在需要时准备输入起点

- `needsConfirmation` 为零时跳过 `apply`。其他情况按[输入起点复核](MILKY.md#预览和准备输入起点)核清每个范围，让用户确认处理依据，再由助手生成私有 `APPROVAL` 文件。只给核准的空目标设零起点。保留旧缺口时原样携带 `sourceGaps` 证据。不能确认归属、目标已有未核准历史或证据不全就停下，不批量猜选。
- 正式写入前排空并停止桥接，确认独占控制根，在有效数据上重新预览、核对和确认。清单或配置过期就重新预览，不能照搬演练结果。确认文件的 `manifestDigest` 必须对应本次清单。

```sh
node scripts/input-state-preflight.mjs apply --data "$DATA" --milky "$ROUTE" --manifest "$PLAN" --confirm "$APPROVAL"
```

成功结果中的 `configurationChanged: false` 表示只写了经核准的输入起点。旧范围与发送记录都保留。按原方式启动目标版，先保持全局暂停。新旧网关都要避免自动抢登同一 QQ。

### 3. 接管并验收

1. 核对目标账号已无在途工作，按原运维方式停止这一只旧网关并处理它的自动拉起，保留回退资料。按[单账号接管](MILKY.md#单账号接管与回退)在管理台编辑**原连接**，选择 LLBot · Milky，照 `route.json` 填写地址、变量名和内网选择，保留原启用状态。核对预览只影响该连接及其角色再保存。遇到并发修改或范围变化就重新预览。不要直接覆盖运行中的配置文件。
2. 保存后处于待接管状态。确认对应旧客户端已停止，再由用户登录目标实例并扫码。运行 `npm run doctor -- --data "$DATA" --json`，检查 `milky:<连接ID>`、账号归属、协议和模型。原本处于 live 的部署用「仅观察」核对事件通道，再手动「连接 QQ」。原来停用或隔离的保持原状，明确标为尚未接管。
3. 检查 `connected`、`gatewayInfo.accountMatches`、`routeState` 为 `active`、`manualConnectRequired` 为 `false`，以及后端、白名单、原暂停偏好、记忆和未确认投递。等 10–30 秒复查所有连接。核对 `requiresFriendCheck` 的对象后再允许私聊。技术检查通过并获准恢复后，按[更新手册第 7 步](AI-UPDATE.md#第-7-步确认恢复发言停下来)恢复原来允许的活动。仍待接管的账号不要用全量解暂停命令带起。
4. 优先观察自然来信、回复和确认回执。没有真实流量就明确记录“收发待验证”，不代用户试发。核验通过后再迁移下一只，先前停用、隔离或待人工处理的账号另列。已迁移的账号重跑时不重复改配置。
5. 如用户希望恢复空间、收藏到 QQ 或私聊输入提示，单独复核公开发布、每日限额和原有授权，再按[本机 Satori](MILKY.md#可选的-satori-补充能力)逐只启用。仅本机回环地址，每只独立端口和密钥。只读核验身份和授权范围，未经单独授权不发说说、不收藏、不试发消息。

## Docker 注意事项

在原 Compose 项目中保留原数据卷。先核对 `qq-agents` 服务镜像的 `/app` 正是目标版，容器内置的代码可能与受管升级后的运行版本不同。下例将同版本的预检脚本只读挂载入一次性容器，`CODE` 为目标源码目录，`PRIVATE` 为本机私有工作目录，挂载文件须对容器的 `node` 用户可读，输出目录可写。以下示例针对正式数据卷，演练要换为副本。

```sh
docker compose run --rm --no-deps -T --entrypoint node -v "$CODE/scripts/input-state-preflight.mjs:/app/scripts/input-state-preflight.mjs:ro" -v "$PRIVATE:/review" qq-agents scripts/input-state-preflight.mjs preview --data /data --milky /review/route.json --manifest /review/plan.json
```

需要离线写入时先停止原桥接，复核正式清单后将 `preview` 换为 `apply` 并追加 `--confirm /review/approval.json`。不启动额外桥接，不删除卷。跨容器的 LLBot 不启用本机 Satori。

## 失败和交付

- `INPUT_BASELINE_CONFIG_INVALID` 时核对所选世界、原连接 ID 和文件字段，检查是否误用旧令牌变量、传入密钥值或沿用旧内网地址。`INPUT_BASELINE_STALE` 时重新预览并确认。不要改写清单摘要或跳过核验。
- 旧网关仍工作且未切换时保持原路由。切换后无法核实身份或接收事件时，仅停受影响的连接，保留现场。若原网关可用，先停新实例，按原网关、编号空间与启动登记恢复该账号，核对归属后再接管。涉及版本回退先按[更新失败处理](AI-UPDATE.md#更新失败时先停下来再恢复)评估新数据，不能拿旧整库覆盖新记忆、草稿和投递。
- 交付时报告运行提交、备份可恢复性、各账号的网关与后端、原权限和暂停、待确认投递、真实收发证据和剩余人工步骤。区分“预检通过”“已接管”“已验证收发”。不要对外提供原始清单。
