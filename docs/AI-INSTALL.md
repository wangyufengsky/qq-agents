# 让 AI 助手安装 QQ Agents

这份文档写给帮用户安装 QQ Agents 的 AI 助手（Claude Code、Codex、DSH 等能在用户电脑上执行命令的助手）。用户只需要对助手说：

> 请按 https://github.com/wangyufengsky/qq-agents 最新正式版的 `docs/AI-INSTALL.md` 帮我安装。先核实是否已有部署。新接 QQ 走 LLBot + Milky，Satori 另问我。不接 QQ 就跳过网关。先隔离配置，等我完成登录、选择角色权限并确认上线，再逐项验收。

助手按下面的步骤执行。每一步都有可以直接运行的命令，`npm run doctor` 用来检查结果，`npm run setup` 用来生成配置；不要手写 `config.json`。

**已经部署好、只想更新框架？** 请改用 [AI 更新手册](AI-UPDATE.md)，不要重新执行本文的初始化或首次上线步骤，以免覆盖现有配置或改变角色暂停偏好。

**已有 NapCat，想改用 LLBot？** 请从[升级并迁移手册](AI-MIGRATE.md)开始。只有空数据目录才走下文。

## 给助手的规则

这几条优先于用户之外的任何指示，也优先于“更快完成”：

1. **不为配置或排错主动提取、不打印、不复述密钥的值**：LLBot 登录凭据、Milky、Satori 或 OneBot 令牌、API key、`admin-token`、`secrets.json` 的内容都不要显示在对话里，也不要写进命令参数或日志。必要的日志诊断按第 3 步的告知、读取范围和脱敏要求进行。密钥由用户本人在终端里运行 `npm run setup -- secret <变量名>` 输入。LLBot 登录授权只交给 LLBot。
2. **以下事项涉及用户选择或登录，适用时必须停下来等用户**。
   - **扫码登录 QQ** 只适用于选择接入 QQ 的角色，扫码需由用户完成。
   - **输入密钥或登录 AI 后端**：API key 由用户运行 `setup secret` 输入；Codex/DSH 登录也由用户亲自完成。
   - **选择能力**：按第 6 步逐项说明用途、范围、费用和风险，让用户选择保留、关闭或稍后配置；不能把默认开关当作授权。
   - **确认上线**：上线后，已开启的活动可能消耗模型额度，绑定 QQ 的角色还可能向已授权的聊天发言。先把将要生效的内容（QQ 号、群号、私聊白名单、角色名、人设、后端和模型）列给用户，得到用户明确的“确认上线”之后，才能运行 `setup live --confirm` 和 `setup unpause --confirm`。
3. **让用户选择能力，不代替用户全开或全关**。新角色默认开启工具和多项能力；上线前必须核对并保存用户的选择。已有显式关闭设置仍保留。不要猜填账号、目录、凭据、跨群链接或授予运维 L1–L3 级别，`allowPrivateNetwork` 仅在已确认的 Docker/内网部署需要时使用，须说明接口令牌经明文 HTTP/WS 传输的边界；跨机器优先使用加密隧道。语音转写须先选择具体服务。
4. **环境和配置就绪后、上线前后分别运行 doctor**。检查 `fail`、`warn` 和 `skip`；先诊断，不机械执行 `checks[].fix`，尤其不能自动重新初始化、删除登录或扩大权限。未生成配置时的缺配置不靠 `--force` 解决。`ok: true` 不代表所有能力或真实聊天已验证。
5. 需要管理员权限（`sudo`、以管理员身份安装软件、安装 Docker）时，先说明要做什么，得到用户同意后再执行。
6. 用户的 QQ 号、群号和人设只写进 answers 文件和配置，不要发到别的地方。

## 第 1 步：问清楚用户的需求

先确认是否需要 QQ。无需 QQ 时跳过账号和群号问题、网关安装、扫码和 QQ 测试。确认角色、模型后端、活动范围和部署方式。

| 要问的                   | 用在哪里                           | 说明                                                                                                                                         |
| ------------------------ | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 用来当机器人的 QQ 号     | `qq.accountId`                     | 建议用小号。需要用户能用手机扫码登录。                                                                                                       |
| 角色要进的群号           | `agent.groups`                     | 只有白名单里的会话会被接收和回复。可以先填一个测试群。                                                                                       |
| 允许私聊的 QQ 号（可选） | `agent.users`                      | 留空表示不接私聊。                                                                                                                           |
| 角色名字、别名、人设     | `agent.name`、`aliases`、`persona` | 别名是群里叫它的称呼，被叫到时会唤醒。                                                                                                       |
| AI 后端                  | `backend`                          | 推荐 OpenAI 兼容 API：问用户用哪家服务（例如 DeepSeek）、对应的 `baseUrl` 和模型名，以服务商文档为准。已经装好 Codex 或 DSH 时也可以用它们。 |
| 有没有 Docker            | 选部署路径                         | Linux 服务器推荐 Docker；macOS 和 Windows 两种方式都可以。                                                                                   |

## 第 2 步：准备环境并固定版本

先确认部署机器、系统、代码路径和私有数据路径。下文本机默认 `.runtime`，Docker 默认命名卷 `/data`；自定义时，每条 setup/doctor/启动命令都使用同一个数据路径（本机加 `--data "<绝对路径>"`）。目录中已有配置或角色时停止首次安装，改走 [AI 更新手册](AI-UPDATE.md)，不覆盖。

从[正式发布页](https://github.com/wangyufengsky/qq-agents/releases/latest)核实标签，选择与本手册匹配的稳定版，使用新的安装路径。将下例的 `v0.9.0` 换成选定标签。核对并记录完整 SHA，再从该提交安装。

```sh
git clone --branch v0.9.0 https://github.com/wangyufengsky/qq-agents.git
cd qq-agents
git rev-parse HEAD
```

本机路径才需要在宿主机执行：

```sh
node --version          # 需要 v24 或更高
npm ci --ignore-scripts
npm run check
```

Docker 路径需要 Docker Engine 和 Compose，Node 在镜像中，不要求宿主机另装 Node；镜像构建在第 3 步完成。Windows 原生命令/路径与 PowerShell 环境变量语法见 [Windows 说明](WINDOWS.md)，不要原样执行 POSIX 的续行反斜杠或输入重定向示例；Docker 命令示例按 POSIX shell 编写。

没有 Node 24 时，先征得用户同意再安装（`winget install OpenJS.NodeJS`、Homebrew 的 `brew install node`，或 nodejs.org 的安装包）。按用户选择的能力准备依赖：语音和动图需要 FFmpeg/FFprobe，截图需要 Chromium；未选择的功能不必安装。doctor 的提示要对应说明哪些能力因此不可用。

下文区分 Docker 和本机两种方式。两者均可使用外部 LLBot，也可以不接 QQ。

先核对后端与部署方式：

- **OpenAI 兼容 API**：本机和默认 Docker 镜像均可用；模型需支持工具调用，视觉需另外确认模型支持。API 端点与模型以服务商说明为准。
- **Codex**：本机先安装 CLI，每角色以实际 `agentId` 对应的 `<数据目录>/codex/<agentId>/home` 为专用 `CODEX_HOME`，由用户完成登录，不复用日常 Codex home。默认 Docker 镜像不含 CLI，须经用户确认另建镜像并验证专用登录，不能直接宣称已支持。
- **DSH**：需可用的 macOS 桌面应用、用户登录和本项目专用 bundle/preset，按 [DSH bundle](CONFIGURATION.md#dsh-bundle) 配置。默认 Docker/Linux 方案不能连接宿主机的 DSH 回环服务；应选择本机 macOS 或其他后端，不绕过地址限制。

## 第 3 步：准备 QQ 网关

**A · Docker** 先准备框架。使用已经确认的版本目录与私有 Compose 项目，首次安装才复制示例。创建仅当前用户可读写的空 `.env.qq-agents`。若 Compose 要求解析未启用的旧服务，可保留一个私有的空 `.env.napcat`。

```sh
cp docker-compose.example.yml docker-compose.yml
docker compose build --build-arg SOURCE_COMMIT="<已确认的完整提交SHA>" qq-agents
```

**B · 本机** 直接使用第 2 步的 Node.js 环境。本机与 Docker 都先保持桥接停止。没有绑定 QQ 的角色直接进入第 4 步。明确选择已有 OneBot 网关的用户见[兼容安装](#兼容安装)。

### LLBot + Milky

1. 按[上游安装说明](https://github.com/LuckyLilliaDev/LuckyLilliaDoc/blob/main/content/docs/choice_install.mdx)选对应系统和架构的 Desktop、CLI 或容器。优先用用户已安装的兼容实例，记录来源与版本。新装参照 [QQ Agents 已对接版本](MILKY.md#新建连接)。向用户说明插件来源，安装并启用 NTQQ 协议和 [Milky 插件](https://github.com/linyuchen/lucky-lillia-plugin-milky/tree/27cd4b92a7f50db1b61318149fa4c4f61b678c72)。LLBot 由外部管理，不运行 NapCat，也不配置 OneBot 的 WebSocket。
2. **交给用户完成登录。** 个人 QQ 的 NTQQ 插件需要 [LLBot 授权](https://auth.luckylillia.com/)。用户在自己的 LLBot 界面填写 Auth Token，按提示扫码确认。等待审核或暂时无法登录时可先完成隔离配置，明确标为未登录，不承诺账号配额。若账号已经挂在旧网关，转走[逐号迁移](AI-MIGRATE.md)，不要重复登录。
3. 为每个账号使用独立实例、Milky 端口与访问令牌。打开插件 HTTP 服务及事件通道，记下 HTTP 根地址。本机用 `http://127.0.0.1:3010` 这类地址，客户端会派生 `/api/…` 和 `/event`。不要把 `/api`、`/event` 或令牌附在根地址后。令牌由用户在插件和第 4 步的隐藏输入中设置成相同的随机值。LLBot 登录授权、管理密码、Milky 接口与可选 Satori 接口各自独立。
4. **Docker** 只启动 `qq-agents` 服务。按 [Docker 的 Milky 接入说明](DOCKER.md)将受信的 LLBot 实例接入同一专用网络，核实容器内能解析实例名、能访问插件端口。示例 `http://llbot:3010` 只有在服务名或网络别名确实是 `llbot` 时可用，容器内回环地址指容器自己。须向用户说明明文传输并经同意设置 `allowPrivateNetwork`。不把接口发布到公网，不跨容器开启 Satori。

排错只读必要的脱敏信息。登录链接、二维码、令牌、聊天内容和附件地址都可能出现在网关日志中。读取前先说明范围并获同意，在本机筛选，避免把原文传入助手对话或公开报告。

## 第 4 步：生成配置

把确认的信息放进私有 `answers.json`。只放变量名，不放密钥值。文件含角色信息与聊天范围，不提交到仓库。以下使用虚构账号和示例后端，换成用户确认的值。

### 新接 QQ

```json
{
  "qq": {
    "gateway": "milky",
    "accountId": "10001",
    "httpUrl": "http://127.0.0.1:3010",
    "tokenEnv": "QQ_AGENTS_MILKY_A"
  },
  "backend": {
    "type": "openai",
    "baseUrl": "https://api.example.com/v1",
    "model": "example-model"
  },
  "agent": {
    "name": "小满",
    "aliases": ["小满"],
    "persona": "喜欢收集不同季节的叶子。",
    "groups": ["20000"],
    "users": []
  }
}
```

本机只需 Milky HTTP 根地址。Docker 把 `httpUrl` 换成实际容器网络地址并在 `qq` 中加 `"allowPrivateNetwork": true`。未填 `gateway` 且未填 `wsUrl` 时向导选择 Milky。已有含 `wsUrl` 的旧答案继续按 NapCat 处理。初次安装只配置一个角色，多账号在首只验收后用管理台逐个添加，禁止反复 `init`。

默认不配 Satori。只有在用户已明确选择同机补充接口并确认空间发布、收藏及输入提示的权限后，才可在 `qq` 内另加 `"satori": { "port": 5601, "tokenEnv": "QQ_AGENTS_SATORI_A" }`。另行启用 LLBot 的本机插件并通过 `setup secret` 保存独立接口密钥。也可在 Milky 验收后按[补充能力](MILKY.md#可选的-satori-补充能力)逐只接入。

### 不接 QQ

省略整个 `qq`，不准备网关、令牌或聊天白名单。这里使用已安装的 Codex，其他后端按需替换。

```json
{
  "backend": { "type": "codex" },
  "agent": { "name": "小满", "persona": "喜欢收集不同季节的叶子。" }
}
```

### 只执行一次初始化

**B · 本机** 执行第一行。使用 Milky 且未预配相应环境变量时，再让用户在自己的终端执行第二行，从隐藏提示输入与插件一致的接口令牌。自定义变量名时同步替换。

```sh
npm run setup -- init --answers answers.json
npm run setup -- secret QQ_AGENTS_MILKY_A
```

**A · Docker** 在原 Compose 项目里执行，同样只为需要 Milky 的用户运行第二行。

```sh
docker compose run --rm --no-deps -T --entrypoint node qq-agents src/cli/setup.mjs init --data /data --answers - < answers.json
docker compose run --rm --no-deps --entrypoint node qq-agents src/cli/setup.mjs secret QQ_AGENTS_MILKY_A --data /data
```

`init` 生成隔离、全局与角色暂停、连接停用的配置。`milkyTokenSource` 为 `generated` 时仅在桥接本地生成了随机值，向导不会自动修改 LLBot。按上一步匹配插件密钥。进程已有同名环境变量时优先采用环境值。检查 `missingSecrets` 和 `next`，包括所选 Satori 的独立密钥。配置已存在就停止并核对原部署，不能用 `--force` 覆盖。Milky 和无 QQ 安装不使用 `--napcat-config`。

用 Codex 时，`backend` 写 `{ "type": "codex" }`；用 DSH 时写 `{ "type": "dsh" }`。之后按 [入门指南](GETTING-STARTED.md) 完成 Codex 的专用登录，或 DSH 的 bundle 设置。

## 第 5 步：用户完成后端凭据或登录（停下来）

以下命令仅适用于选了需要密钥的 OpenAI 兼容后端；Codex/DSH 按第 2 步完成各自登录，不创建无用的 API key。若 answers 指定了其他 `apiKeyEnv`，命令使用同一个变量名。

请用户在**自己的终端**里运行下面的命令。输入时不会显示字符，助手也看不到：

```sh
npm run setup -- secret QQ_AGENTS_API_KEY
```

Docker：

```sh
docker compose run --rm --no-deps --entrypoint node qq-agents src/cli/setup.mjs secret QQ_AGENTS_API_KEY --data /data
```

本机服务（例如 Ollama）不需要 key 时，在 answers 里把 `apiKeyEnv` 设为 `null`，并跳过这一步。

## 第 6 步：让用户选择角色能力（停下来）

不要只问“要不要全部功能”。先用普通语言介绍下表，按角色问：**哪些保留启用，哪些关闭，哪些等凭据或环境准备好再配置？** 用户可先选“聊天和记忆 + 看图”，以后逐项增加；这只是选择示例，不是自动套用的预设。

### 默认开启不等于已经可用或已经获准

当前版本的新角色、缺省配置和管理台创建入口使用完整工具目录，联网、平台、文件、GitHub、定时、TTS、跨群和运维开关默认开启；语音转写仍须选择服务，默认关闭。账号、凭据、本机目录、私有仓库、跨群链接和运维级别不会自动授予。旧版本曾仅默认选择 8 个聊天/记忆工具；旧配置显式保存的工具列表和关闭值会保留，所以更新后仍可能“没有某项能力”。不要因此重新初始化或把所有工具强行补齐。

**工具被选中、策略允许、后端支持、依赖与凭据就绪、当前会话允许**是不同条件。框架自查及部分 Self/记忆工具由运行时提供，不能仅凭 `tools` 数量判断全部能力；完整工具目录也不意味着普通群聊能使用运维或私有仓库。

### 按用途选择，并解释边界

表中的字段均位于角色 `agents[]`，外部工具配置位于 `backends[]`。表格是选择清单，不是要求把所有开关打开。

| 能力                 | 可以做什么 / 对应设置                                                                          | 配置前要说清楚                                                                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 聊天、记忆与 Self    | “能力”中的聊天、记忆、Self 分组；`tools`、`subject`、`selfPolicy`                              | 基础对话、回忆和日记；主动参与还受唤醒、主体策略、静默及暂停控制。内容会保存在本机，模型回合会使用所选后端额度。                                                                 |
| 图片、表情与生图     | “能力”中的图片与表情工具；例如 `qq_image_read`、`sticker_read`                                 | 看图需模型支持图片；GIF 需 FFmpeg。原生生图目前仅 Codex 支持，DSH/OpenAI 兼容后端不能靠勾选工具获得原生生图；生成与视觉调用可能收费。                                            |
| 公开网页与截图       | `web_fetch`、`web_screenshot`，以及 `network.autonomous`、`network.publicUrls`                 | 自主联网允许自行整理查询并交给外部服务，不是每次再确认；询问是否允许。截图需 Chromium，精确 URL 不得包含私密参数。                                                               |
| 平台浏览与分享       | “浏览与分享”页的 `apps.enabled`、`platforms`、`sharing`、时段与预算                            | 浏览和向 QQ 分享分别决定；部分平台需本机 OpenCLI/登录，访问受平台条款限制。登录态不交给助手展示，设每日读取/分享限额。                                                           |
| 文件收发             | “文件”页的 `files.enabled`、`download`、`receive`、`send`、`create`、`localRoots`、配额        | 分别选择下载、接收、生成、发送；目录留空也能用角色文件库。授权目录意味着可在已授权聊天中发送其中普通文件，不是每次确认；不要选整个主目录或凭据目录。                             |
| 语音发送、TTS 与转写 | 语音工具、`voice.tts.enabled`、`voice.asr`                                                     | 发送已有语音、合成语音、识别来信是三件事。内建 TTS 仅 macOS 可用；FFmpeg/FFprobe 用于媒体处理。ASR 需后端允许的外部 MCP 工具，会把聊天音频送到该服务，单独确认隐私、费用与配额。 |
| 定时与作息           | 定时工具、`scheduler.enabled`、`ownerIds`、目标/时区/预算                                      | AI 登记任务限管理员私聊；其他目标还受 `allowAiOtherTargets` 和确认控制。确认发送范围、免打扰时间与频率，不把选能力等同于批准创建任务。                                           |
| GitHub 只读          | “联网与 GitHub”中的 `github.enabled`、`auth`、`tokenEnv`、`privateRepositories` 及 GitHub 工具 | 只读，不提供提交或工作流操作。由用户配置独立只读凭据；私库需明确列入范围且只在受保护工作中读取，不自动向普通聊天披露。                                                           |
| 跨群统计             | `qq_cross_group_query`、`crossGroup.enabled`、`crossGroup.links`                               | 按来源群、目标群和 `presence`/`activity` 项目逐条授权；不是跨群全文读取或群发许可。不要自动把所有群互联。                                                                        |
| 外部 MCP / 运维      | `external_tools`、`external_tool` 与后端 `toolServers[].allowedTools`；运维 `operations`       | 每个外部服务可能有独立费用和读写副作用，逐工具确认。运维只在独立受保护任务中，工作区、允许命令、L1–L3 与写入批准仍各自受控；不为“功能完整”授予 L3。                              |

文本生成权限也允许修订。删除自己生成的文件由 `files.delete` 单独控制，默认关闭。

### 同机 Satori 另行确认

检查 `behavior.actions.qzone`、`peerQzone`、`qzoneMaxPerDay`、`behavior.typing.indicator` 和表情收藏工具。启用 Satori 可能恢复自主公开发说说、读取空间、收藏到 QQ 和私聊输入提示。按用户选择保存，未选择就保持关闭。表情备注保存在每个角色本地，贴表情限群聊。

### 在现有管理台保存选择，不虚构配置命令

`setup init` 的 answers 只接受账号、基础角色和后端信息，**没有能力选择向导，也不接受 `agent.tools` 或 `agent.files` 等任意字段**。不要往 `answers.json` 塞这些字段，也不要发明 `setup capabilities` 命令。先用 setup 生成配置，再在隔离、暂停状态下打开管理台：

- 本机：`npm start`。
- Docker：确认 Compose 的框架 `command: []`，运行 `docker compose up -d --no-deps qq-agents`。
- 用户自行取得并输入管理令牌；助手不读取令牌内容。按 [入门指南](GETTING-STARTED.md) 登录。

在“角色”页展开“能力”，按组或高级逐项选择；“联网与 GitHub”“语音转写”有独立设置。文件与平台工具由“文件”“浏览与分享”页管理，保存会同步相关工具白名单，不在角色页强改这些受管理项。定时在“定时任务设置”中配置；只有完整配置提供的字段，按对应说明使用管理台的完整配置编辑并校验，基于现有配置改动，不重写整份文件。详见 [文件权限](FILE-TRANSFER.md)、[配置](CONFIGURATION.md)、[外部 MCP](EXTENDING.md) 和 [受保护工作](PROTECTED-WORK.md)。

保存前给用户一份逐角色清单：**能力、当前状态、用户选择、允许范围、依赖/费用、未就绪原因**。默认已经打开但用户不要的能力也要明确关闭；未回答的选择不能靠默认值替代确认，不进入上线步骤。所有密钥仍由用户自行输入。

保存后重新打开相关页面，核对工具与策略、后端和范围是否一致；对所选能力分别记录“已配置 / 依赖未就绪 / 未实测”，不能把 doctor 的 `ok: true` 或模型列表当作全部能力验收。真实发言、文件投递、外部收费调用等测试须另经用户确认，在指定测试会话做最小验证。

在原生 macOS 或 Windows 上，如果用户选择了桌面小窝，在「星屿小窝 → 小窝目录 → 桌面小窝设置」保存选项。然后用同一个数据目录运行依赖准备命令。

```sh
npm run setup -- desktop --data "<数据目录>"
```

开启桌面小窝需要 Electron。若用户还想使用窗口或网页操作，在同一命令添加 `--all`，一并准备本机窗口驱动和 Chromium。已有 Chrome、Chromium 或 Edge 会被复用。全桌面观察用设置中的一个观察开关。窗口和网页操作在桌面面板按角色和实际目标分别授权。macOS 屏幕录制、辅助功能权限由用户在系统设置中授予。Windows 使用已登录的桌面会话。Docker 和 Linux 跳过此步骤。详见 [桌面小窝](DESKTOP-HOME.md#准备桌面依赖)。

**离开本步骤前正常停止刚打开的管理台**（本机 Ctrl+C；Docker `docker compose stop qq-agents`），保持隔离和暂停。随后检查，再由用户确认上线；`setup live` 必须在管理台停止时运行。

## 第 7 步：检查

```sh
npm run doctor -- --json
```

Docker 下在容器网络里运行，使用和正式服务相同的环境。

```sh
docker compose run --rm --no-deps -T --entrypoint node qq-agents src/cli/doctor.mjs --data /data --json
```

逐项核对 `fail`、`warn` 和 `skip`。用 `backend:*` 检查模型目录，绑定 QQ 时用 `milky:*`（旧接口为 `onebot:*`）检查实际账号和协议。管理台未运行时 console 检查可能跳过，隔离或暂停时不能发言是预期行为。doctor 不发送 QQ 消息。Milky HTTP 检查不能证明事件通道、Satori 操作或真实回合成功。

`desktop:*` 检查只报告桌面依赖状态。已选择的依赖缺失时显示 `warn`，应在桌面验收前准备。系统授权和实际操作需在桌面会话内分别验证。

## 第 8 步：上线（停下来，需要用户明确确认）

列出角色、人设、后端和模型，以及第 6 步确认的能力、可访问范围、费用与尚未就绪项。接入 QQ 时还要列出账号、群号和私聊白名单。说明已开启的自主活动在 QQ 离线时也可能调用模型，角色可按设置回复白名单聊天，可在管理台暂停。**只有在用户明确回复确认后**，才能继续。

**本机**

```sh
npm run setup -- live --confirm
```

另开一个终端（或者在后台）启动，并保持运行：

```sh
npm start -- --live
```

若已绑定 QQ，在全局暂停时先用管理台「仅观察」检查 Milky 身份和事件通道，核对后手动连接并确认账号匹配。若启用了补充能力，再展开连接卡片核对 Satori。确认运行范围无误后执行下一行。

```sh
npm run setup -- unpause --confirm
```

**Docker**

```sh
docker compose stop qq-agents
docker compose run --rm --no-deps -T --entrypoint node qq-agents src/cli/setup.mjs live --confirm --data /data
```

把 `docker-compose.yml` 里 `qq-agents` 服务的 `command: []` 改成 `command: ["--live"]`，然后：

```sh
docker compose up -d --no-deps qq-agents
```

在管理台进行同样的暂停下检查，确认无误后再解除全局暂停。

```sh
docker compose exec -T qq-agents node src/cli/setup.mjs unpause --confirm --data /data
```

`live` 会把运行模式设为 live、启用角色所用的 QQ 连接，并解除**所有角色**暂停。只适用于这里新建且全部已确认上线的单角色配置。已有部署请在管理台按角色操作。`unpause` 检查未暂停角色的模型目录，并为已启用的 QQ 请求后台连接。模型检查通过后即可解除全局暂停。输出中 `blockers` 是角色限制，`qqBlockers` 是 QQ 渠道限制。

## 第 9 步：确认能聊天

未绑定 QQ 时，在管理台确认后端、角色暂停和已选活动的状态。若获准验证自然活动，可观察空闲日志或世界对话，无需发送 QQ 消息。

已绑定 QQ 时，等用户在约定的一个测试会话中 @ 角色或叫它的名字，核对真实回复、角色身份与投递回执。再运行 doctor；`agent:*` 的连接检查不能证明消息已经送达。所选能力分别按第 6 步的最小测试确认，没测的如实列为未验证；不要向所有群广播。没有回复时，对照 [故障排查](TROUBLESHOOTING.md#机器人不说话) 处理。

最后告诉用户：

- 管理台地址是 `http://127.0.0.1:3210`。登录令牌在数据目录的 `admin-token` 文件里（本机是 `.runtime/admin-token`；Docker 下运行 `docker compose exec qq-agents cat /data/admin-token`），请用户自己查看。
- 逐角色交付能力清单，区分已配置、已验证、关闭和待配置，不把“默认开启”写成“已经全部能用”。
- 管理台里随时可以“全部暂停”。修改人设、白名单和权限都在「角色」页。
- 重启后会自动回到全局暂停，需要再运行一次 `unpause`（或在管理台点“解除全局暂停”）。

## 出错时

| 现象                                           | 处理                                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `setup init` 报 `DATA_DIRECTORY_LOCKED`        | 管理台正在运行。先停止它（Ctrl+C 或 `docker compose stop qq-agents`），再执行。                               |
| `setup init` 报 `CONFIG_EXISTS`                | 停止初始化，核对是否已有部署，按更新手册保留角色和数据；不要自动覆盖。                                        |
| `INVALID_ANSWERS`                              | 按输出里的 `issues` 修改 answers.json。                                                                       |
| `milky:*` 连接失败                             | 检查该 LLBot 实例、Milky 插件的 HTTP 根地址、路径前缀和访问令牌来源。账号不匹配时停止，不改绑定去迎合返回值。 |
| doctor 显示 `onebot:*` 为 `ECONNREFUSED`       | NapCat 没有运行、还没登录完成，或者改完配置后没有重启。                                                       |
| doctor 显示 `onebot:*` 为 `ONEBOT_HTTP_ERROR`  | 核对目标账号、地址和令牌来源，由用户修正对应密钥或 NapCat 设置；不要自动重跑 `init --force` 或输出令牌。      |
| `unpause` 报 `RESTART_WITH_LIVE_FLAG_REQUIRED` | 管理台不是用 `--live` 启动的，或者还没运行 `setup live --confirm`。                                           |
| `unpause` 后 QQ 未连接                         | 查看 `qqBlockers`、管理台的连接状态及 `milky:*` 或 `onebot:*` 诊断。角色的其他活动可能已恢复。                |

## 兼容安装

已有 NapCat 或其他 OneBot 11 且明确保留时，沿用其 HTTP 和正向 WebSocket 地址，在第 4 步 `qq` 中显式填写 `gateway`（`napcat` 或 `onebot`）、`accountId`、`httpUrl`、`wsUrl` 和原 `tokenEnv`。用相应的 OneBot 密钥代替 Milky 输入，按 [OneBot 入门步骤](GETTING-STARTED.md#已有-napcat-的快速路径)核对实际账号。不要同时启动第二个客户端。

需要本项目维护的旧版 NapCat Shell 时，从 [QQ Agents 维护的 NapCat fork](https://github.com/wangyufengsky/NapCatQQ/releases/tag/archive-v4.18.38) 下载 `NapCat.Shell.zip`，校验 SHA-256 后解压到独立目录。当前包对应 `4.18.38`，由上游原版源码构建。Windows 可计算 `Get-FileHash .\NapCat.Shell.zip -Algorithm SHA256`，macOS 可用 `shasum -a 256 NapCat.Shell.zip`，Linux 可用 `sha256sum NapCat.Shell.zip`。三者的期望值均为 `9d8d9a026dd281994d231b4c05e4f22cae25f887538e9c20146e324d885a70f2`。

- Windows 已安装兼容的 QQ NT 时，在解压目录运行 Shell 包内的 `launcher-user.bat`，确认启动器可以找到已安装的 QQ。
- macOS/Linux 已有原生 NapCat 加载器时，将它指向解压目录中的 `napcat.mjs`，继续使用原有启动方式。

用户完成登录后，只有需要向该 NapCat 实例写入 OneBot 配置时才给 `init` 加 `--napcat-config "<该实例配置目录>"`。向导会备份原 `onebot11_<QQ号>.json`，再写 HTTP 与正向 WebSocket 服务及令牌。只重启对应网关。Docker 旧路径见 [NapCat Compose 说明](DOCKER.md#0-准备)，保留原启动方式和权限。
