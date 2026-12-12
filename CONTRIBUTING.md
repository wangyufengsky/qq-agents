# 参与贡献

感谢你愿意改进 QQ Agents。这个项目管理真实的 QQ 账号、AI 后端凭据和聊天记录，所以除了代码本身，提交前的隐私检查同样重要。参与本项目即表示同意遵守 [行为准则](CODE_OF_CONDUCT.md)。

## 先开 Issue 再动手

- 修错别字、补测试、修一个明确的小问题：可以直接提 PR。
- 新功能、改变默认行为、调整配置格式、新增依赖、跨多个模块的重构：请先开 Issue 说明要解决的问题和打算的做法，讨论清楚再写代码，避免白做。
- **安全问题不要开公开 Issue**，按 [安全策略](SECURITY.md) 通过仓库 Security 页私下报告。

## 开发环境

需要 Node.js 24 或更高版本（使用内置 SQLite）。运行完整测试还需要 FFmpeg 和 FFprobe（语音和 GIF 相关测试会直接调用它们）。

```sh
npm ci --ignore-scripts
npm start
```

`npm start` 默认使用当前目录下的 `.runtime/` 作为数据目录、端口 3210。新建的配置处于隔离模式（`mode: isolated`），全部暂停，**不会连接 QQ、不会运行模型回合**，可以放心在管理台里点每个页面。需要独立数据目录时用 `node src/main.mjs --data /path/to/private-data`。登录方式和更多说明见 [README](README.md) 与 [入门指南](docs/GETTING-STARTED.md)。

数据目录（`.runtime/` 等）里是运行配置、令牌和聊天记录，已被 `.gitignore` 排除，不要提交，也不要附到 Issue 或 PR 里。

编码助手的模块导航、验证与交付要求见根目录 [AGENTS.md](AGENTS.md)。每项新修改（包括文档）须从最新 `origin/main` 新建独立 worktree 和 `codex/` 分支，不在本地主目录的 `main` 上直接开发。

## 开发空间收尾

启用本仓库的 Git 钩子后，主线合并或快进会运行只读摘要。它显示主工作区所在卷的可用空间、附加工作树数量和发布、备份目录数。低于 30 GiB 时提醒，低于 20 GiB 时优先清理。钩子不会删除文件、上传清单或阻止合并。变基、直接提交和没有发生合并的同步可能不触发钩子。每次完成交付仍需在主工作区检查。

```sh
node .githooks/cleanup.mjs
```

本机若将部署与仓库分开存放，可在本地登记包含 `data/deployment.json`、`releases/` 和 `backups/` 的部署根目录。只在可信仓库配置，不要提交实际路径。没有配置时只统计仓库的 `.runtime/`。详细清单会包含本地路径，不能直接贴到公开的 PR。

```sh
git config --local qqagents.deploymentRoot "<部署根目录的绝对路径>"
node .githooks/cleanup.mjs --summary
```

1. **PR 合并后**，获取最新远端主线，快进本地 `main`，确认会话已结束。经授权后在主工作区根目录逐个运行 `node .githooks/cleanup.mjs --remove-worktree "<清单中的绝对路径>"`。只移除已并入 `origin/main` 的附加分支工作树，保留分支。已锁定、分离 HEAD、有改动、未跟踪文件或额外忽略文件时停止。仅放行根目录下被忽略的 `node_modules/` 和 `.DS_Store`。操作前确认依赖可重建。占用检查依赖 `lsof`，缺失、权限不足或发现占用时不执行。工作区管理工具创建的目录通过原工具回收。
2. **部署稳定后**，按[更新指南](docs/UPDATES.md)核对版本、健康状态、数据库完整性、配置和恢复所需的私有文件。默认保留当前版本、可回滚版本和一套匹配的完整备份。升级失败、数据迁移尚未验收或需要旧版本继续服务时多保留相应材料。先验证新备份，再轮换旧备份。
3. **逐项复核发布和备份目录**。清单标出保留项、进程占用、部署及配套备份记录中的目录名引用。部署记录可以只提供当前代码位置。缺少回滚或备份信息时保留所有未识别目录，不影响其他工作树的检查。待复核表示未匹配到这些记录，无法检查占用时另作标注。先检查其他启动配置、进程、符号链接、构建来源、额外文件及回滚依赖，核准后再由维护者按明确路径清理。此命令不删除发布目录和备份，不扫描真实数据目录的内容。
4. **测试和演练结束后**，停止本任务的进程，保存必要的脱敏报告，清理本任务创建的临时检出、可重建依赖和演练副本。避免按日期、目录前缀或通配符批量删除。清理后重新运行摘要核对剩余空间。

## 提交前：`npm run verify`

每个 PR 都必须在本机通过 `npm run verify`。`npm test` 与 `npm run verify` 默认使用 `QQ_TEST_TIER=full`。可以用 `QQ_TEST_TIER=cross-platform npm run verify` 在本机复跑精简档，PowerShell 可先设置 `$env:QQ_TEST_TIER = 'cross-platform'` 再执行。两档使用相同的测试文件入口。精简档减少会话配置、礼物商品、消息时序基准和 F5 恢复的规模矩阵，省去两个仅检查 Chromium 地图轮询和相机行为的用例，保留平台相关、数据事务和权限检查。

Draft PR 跳过 Verify 的全部作业，转为 Ready 后运行。Ubuntu 始终使用 `full`。普通 PR 的 macOS 和 Windows 使用 `cross-platform`，当 PR 涉及 [选档脚本列出的路径](scripts/verify-test-tier.mjs) 时升为 `full`，包括会话、运行时配置、消息调度、媒体和桌面入口、礼物交易、SQLite 与恢复、锁文件和选档逻辑。每个相关作业使用检出的 PR 合并提交与其目标分支父提交的完整路径差异选档，检查删除及改名两端。无法确认差异时使用 `full`。推送 `main`、每天北京时间 03:17 的计划运行以及手动运行 Verify 都使用三平台 `full`。发版前可复核目标提交的三平台全量记录，或在 Actions 的 Verify 中手动执行全量；发布流程与权限照常。

Ubuntu 独立验证真实浏览器的首次房间渲染，再执行 `npm run verify`。媒体工具优先使用通过实际消费路径探测的 runner 内置版本。Ubuntu 26.04 amd64 可恢复或下载固定的 [FFmpeg-Builds 月度构建包](https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/autobuild-2026-11-30-12-45)，核对 SHA-256 后解包并再次探测。校验、加载或探测失败时使用 apt 并复验。缓存按镜像版本、发行版、架构和工具构建区分，仅 `main` 的推送作业写入。macOS 编译 Swift 窗口捕捉辅助程序，执行选档后的 `npm test` 及 `npm run privacy-scan`。

Windows 框架与 CLI 隔离检查、四个测试分片并行运行。`verify (windows-latest)` 要求框架作业及四个分片全部成功。每个分片先在本 runner 以 15 秒启动预算首次打开受管浏览器，记录启动、出图和清理耗时。随后要求持有 CDP 管道的浏览器退出时，Windows Job Object 清理后代进程的指定用例确实执行且通过。常规测试由 `npm run test:files` 执行，每片最多同时运行两个文件。测试集包含打包启动及资源字节校验，第四片另检查检出文件的 LF 行尾、原生拖放、窗口覆盖及隐私。

`node scripts/windows-test-shards.mjs <1–4>` 按当前 `QQ_TEST_TIER` 列出对应分片。分片从当前 `test/*.test.mjs` 自动分配。耗时来自 [#548 Ready](https://github.com/wangyufengsky/qq-agents/actions/runs/48222105535) 和 [#548 合并后的 main](https://github.com/wangyufengsky/qq-agents/actions/runs/48224716336) 的 Windows 顶层测试，按文件归属求和，取两个样本中较大的值。精简档按各样本省去的用例折算。缺少数据的新文件使用实测文件耗时的中位数。第四片额外计入 25 秒串行原生烟测，包含 Electron 下载及解压。分片权重是负载估算，实际耗时还受两路并发重叠、文件初始化和 runner 性能影响。

`npm run verify` 依次执行：

| 步骤     | 命令                     | 检查内容                                                                                                                                                      |
| -------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 语法检查 | `npm run check`          | 对 `src`、`public`、`scripts`、`test`、`vendor` 下所有 `.mjs`/`.js` 运行 `node --check`。                                                                     |
| 代码规范 | `npm run lint`           | ESLint 检查 `src`、`scripts`、`test`、`public` 下的全部代码（`vendor` 除外，规则见 `eslint.config.mjs`）。                                                    |
| 类型检查 | `npm run typecheck`      | `tsc` 按 JSDoc 检查文件头带 `// @ts-check`、并列在 `tsconfig.json` 的 `include` 里的模块；新模块能通过时请一起纳入。                                          |
| 默认配置 | `npm run defaults:check` | `examples/config.example.json` 必须与运行时默认配置一致；改了默认值后运行 `npm run defaults:write` 重新生成。                                                 |
| 测试     | `npm test`               | `node --test --test-timeout=120000 test/*.test.mjs`：每个测试最多 2 分钟，挂住时直接报出是哪个测试。测试使用临时目录和本地假网关，不调用模型，不连接真实 QQ。 |
| 格式     | `npm run format:check`   | Prettier 检查代码、`docs`、`examples`、`README.md`、`.github` 等；用 `npm run format` 自动修正。                                                              |
| 隐私扫描 | `npm run privacy-scan`   | 扫描受 Git 跟踪的文件中的凭据、本机路径、运行数据文件，以及当前有效的提交作者/提交者邮箱。                                                                    |

排查 CI 时，先到失败作业的 **Annotations** 查看原因。macOS 出现 `not acquired by Runner` 且没有执行步骤，计为 runner 分配失败；出现 `exceeded the maximum execution time` 且已有步骤日志，计为执行超时。同一分支被新提交取消的运行单独统计。Windows 分片日志列出完整的 `npm run test:files` 命令，可在本地复跑相同文件集。通过 npm 启动可保留打包启动测试需要的 CLI 路径。

需要真实模型的端到端验收（`npm run acceptance:live`）会消耗模型额度，不属于 `verify`，只在需要时按 [真实后端的本地验收](docs/LOCAL-ACCEPTANCE.md) 单独运行。

## 隐私规则

详细规则和原因见 [公开前检查](docs/PUBLIC-READINESS.md)，要点如下：

- **提交身份**：作者和提交者邮箱必须是 GitHub 设置里提供的 `users.noreply.github.com` 隐私邮箱，只配置在当前仓库：

  ```sh
  git config --local user.email "<id>+<username>@users.noreply.github.com"
  ```

  `Co-authored-by` 行同样会被检查。

- **提交前钩子**：先确认本机没有需要保留的现有钩子，然后启用仓库自带的钩子，它会在每次提交前扫描暂存文件和提交身份：

  ```sh
  git config --local core.hooksPath .githooks
  ```

  提交说明在推送前再检查一次：`node scripts/privacy-scan.mjs --commits origin/main..HEAD`。

- **测试数据**：测试、示例和文档只用明显的占位编号（如 `10000`、`10001`）和占位令牌，不得出现真实 QQ 号、群号、令牌、API 密钥或聊天内容。
- **Issue、PR 和日志**：同样不得附上真实 QQ 号、令牌、`admin-token`、聊天内容、截图中的会话或数据目录文件。需要样本时先脱敏；报告问题时贴错误码，而不是原始日志。

扫描失败时请修改内容或身份，不要通过加入忽略列表来绕过。

## 代码约定

- **模块**：Node.js ESM（`.mjs`），不引入构建步骤。新增运行时依赖需要先在 Issue 里说明理由；`package.json` 中的依赖使用精确版本。
- **注释**：用英文，写“为什么”而不是复述代码：说明约束、边界条件和安全取舍，例如为什么某个错误不能带出原文、为什么某一步只在完整写入后才持久化。显而易见的代码不加注释。
- **错误码**：抛出的错误使用大写下划线的稳定错误码，如 `throw new Error("FILE_PATH_DENIED")`、`Error("CONFIG_CONFLICT")`。不要把服务商返回的错误原文、HTML、请求参数、路径或凭据放进错误信息或日志：它们可能含有密钥和私人聊天内容。需要区分原因时，映射到协议定义的分类（参见 `src/backends/turn-failure.mjs`、`src/tools/errors.mjs`）。
- **权限边界**：能力默认值遵循 `src/core/default-config.mjs` 和 [配置说明](docs/CONFIGURATION.md)，保留已有显式设置；工具开关开启不等于获得发送、外部访问或运维授权。涉及发送、读取他人记忆、外部网络或凭据的改动要同时补上拒绝路径的测试。
- **测试**：行为改动都要有对应测试，放在 `test/*.test.mjs`，复用 `test/helpers.mjs` 中的夹具，不依赖网络和真实账号。
- **用户可见文本**：管理台和文档面向中文用户，术语与 [README 的术语表](README.md#术语表) 保持一致。

## 管理台页面

管理台在 `public/` 下，是几个共享全局作用域的普通脚本（跨脚本用到的名字登记在 `eslint.config.mjs` 的 `browserScripts`）。页面照首页的做法：

- 纯文本使用 `textContent`。需要写入 HTML 时显式转义动态文本，遵循[浏览器 HTML 写入检查](scripts/eslint/README.md)。
- **内容在前，设置在后**：一页最先看到的是这页要看的东西（日志、记录、列表），设置、额度和导入放在下面。
- **次要区块默认折叠**：用 `fold(id, 标题, 内容, { summary, open })`。`summary` 用几个字写出关键状态，不展开也能看懂；`id` 跨渲染稳定（例如 `subject-quota`），浏览器会记住用户展开过的区块。
- **能选就不让人填**：固定几档的值用 `select(key, 标签, 值, [[值, 文字], …])`；QQ 号和群号用 `ids(key, 标签, 值, { kind: "group" | "person" })`，渲染后调用 `fillIds(root, agentId)`，从这个角色认识的群和人（`/api/known-targets`）里提供选项，表单照旧提交逗号分隔的字符串；连续数值用 `range(key, 标签, 值, { min, max, step, unit })`。实在只能手填的（环境变量名、地址、日期），在 `placeholder` 里给出示例。
- **版式固定**：长文本截断（悬停看全文），不撑开卡片；手机宽度（375px）下不能横向溢出。

## 提交信息

标题用英文，加上类型前缀，简短描述改动，除专有名词外用小写，结尾不加句号。仓库历史中的例子：

```text
feat: OpenAI-compatible backend with local sessions
fix: answer every tool call before image messages; drop stale OpenAI fields
feat: bounded backoff auto-reconnect for the OneBot receive channel
docs: turn README and docs into a task-oriented user guide
```

常用前缀：`feat:`（新功能）、`fix:`（修复）、`test:`（只改测试）、`docs:`（只改文档）、`refactor:`（不改变行为的重构）、`chore:`（仓库维护）。正文说明改了什么、为什么，可以用列表；涉及行为或兼容性变化时写清楚影响。一个提交只做一件事。

## 文档

用户文档放在 `docs/`，用中文书写，风格与现有文档一致：面向任务，先说怎么做，再说原理和限制。新增文档时在 PR 描述中说明应加入 README 的哪个索引位置。改变了配置项、默认值或用户可见行为时，同步更新相关文档。**每个 PR 都必须实际更新 `CHANGELOG.md`**，包括修复、测试、重构、依赖、CI 和纯文档改动；写入“未发布”章节，说明真实变化及适用的兼容性影响，创建 PR 后补上其真实编号和链接。没有用户可见行为变化时写明维护层面的改动，不能只在 PR 描述里建议一句日志。

## 提交 PR

1. 获取最新 `origin/main`，为本任务新建独立 worktree 和 `codex/` 分支；在该 worktree 内完成修改与 `npm run verify`。
2. 检查 diff 和提交隐私后提交、推送，再按 PR 模板填写：做了什么、为什么、怎么验证的、隐私自检、文档与 CHANGELOG。
3. 一个 PR 只解决一个问题；大的改动拆成可以独立审阅的几个 PR，不混入无关格式化或重命名。
4. 确认本 PR 的 `CHANGELOG.md` 条目及链接已补齐、当前提交的全部 CI 通过，并满足仓库审查要求后合并 `main`。同步主线或修复失败后必须等待新提交的 CI，不能沿用旧结果。
5. 维护者在干净的本地主目录快进到最新远程 `main`，保留其他未提交工作。
6. 有对应本机部署的维护者按 [AGENTS.md](AGENTS.md#合并后更新本地主代码与服务) 更新实际服务、验证运行版本与各角色健康，并报告 PR、验证及部署结果；外部贡献者不需要操作维护者的私有服务。
