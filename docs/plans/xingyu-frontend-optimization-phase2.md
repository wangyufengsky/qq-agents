# 星屿前端优化 · 第二阶段

接续 [第一阶段计划](xingyu-frontend-optimization.md)，批次 1–6 已在 #492–#502 合并。本阶段先修复第一阶段的遗留问题，再分三步下线纸页小窝。审查基线为 `main@d27fffcc`，文中行号以该版本为准。

## 第一阶段审查结论

| 批次 | 结论 |
| --- | --- |
| 1 | 基本完成。字体从 8 MB 降到 812 KB，许可和改名都已处理；缓存、花园设置防丢失、扩建岛均已完成。**遗留**：页面隐藏时租约仍在计时（见 7.1）。 |
| 2 | 完成。统一轮询加 304、分层渲染、增量面板、拖动性能、花园共用作物美术都已落地。 |
| 3 | 部分完成。注册表已生效，并有新增区域的测试，但服务端还残留重复的名称和每页人数；锚点只支持 9 块地；房间场景的 defs 仍随场景增长。 |
| 4 | 完成，有少量缺陷。三套预设的图纸各 3–5 KB，视觉与设计稿一致；但窗光纹样没有投影到地面，预设会覆盖房主自选的配色。 |
| 5 | 基本完成。剩下少数 img 属性没补，断点也没统一。 |
| 6 | 完成。`astral-world.mjs` 从 1253 行降到 191 行，`app.mjs` 降到 895 行；innerHTML 规则有效（基线 107 条）。该 PR 混入了两项与星屿无关的桌面改动，本身安全，但更新日志里归错了批次。 |

---

## 批次 7：修复遗留问题

| ID | 任务 | 位置 | 验收 |
| --- | --- | --- | --- |
| 7.1 | **隐藏页面时暂停租约。** 内容租约（15 秒）和视图租约（45 秒）在页面隐藏时停止计时。回到前台后先在后台校验，只有服务端判定 401/403 或租约失效时才清空页面。refresh 发现租约到期时直接重新校验，不要先清空、闪一下门页再显示"正在读取"。 | `home-api-lease.mjs:100-120`、`projection-poll.mjs:3,115-150` | 正在阅读正文时切走 2 分钟再回来，正文和滚动位置都在，没有闪回门页 |
| 7.2 | **区分网络错误和代码错误。** 只有 fetch 网络失败、`AbortError` 和超时算作连接失败，计入"连接不稳"。其他异常（渲染错误、TypeError、JSON 解析失败、`PROJECTION_NOT_VALIDATED`）用 `console.error` 输出并按真实原因提示，不能把页面隐藏掉。 | `projection-poll.mjs:155-158`、`home-api-lease.mjs:46-60`、`app.mjs:517-525`、`garden-ui.js:285-302` | 人为注入一个渲染异常：页面不会被隐藏，控制台能看到堆栈 |
| 7.3 | **读取凭据只留一个函数。** 合并成一个导出函数，返回值统一；删掉同一请求里多次重复的 token 比对。 | `astral-sync.mjs:21-27,55,70,121,150-152`、`home-api-lease.mjs:21-27` | 只剩一处实现 |
| 7.4 | **简化动态加载的重试。** 改为失败时显示提示，带一个"重试"按钮，点击就重新 import 一次。去掉按 URL 计数、`?retry=` 参数和自动整页刷新，调用点也不再需要传闭包。 | `lazy-module.js` 及其调用点 | 断网时打开设施，出现提示和重试；恢复网络后点重试即可打开 |
| 7.5 | **窗光投影到地面。** `window-light`（以及 `floor-caustics`）当前画的是屏幕坐标的竖直梯形，猫的房间里窗光已经溢出地板边缘。改为像墙面一样投影到地面平面，并确保落在地板范围内。 | `astral-patterns.mjs:128-137`、`astral-scene.mjs:380-400`、`room-presets.mjs` 中三处 `window-light` | 三套预设的截图中，窗光是贴在地板上的平行四边形，不越过地板边缘 |
| 7.6 | **注册表收尾。** 删除服务端的 `placeNames` 和设施名副本，改读注册表的 label，并统一 `admin-room` 的名称（以注册表中的「桌面小窝」为准）。服务端走廊的 `/3` 改用 `residentsPerPage`。家具抬高高度和"算地面件"的规则移进注册表。未知 kind 不再静默回落到默认值：显示"未知区域"，并 `console.warn` 一次。 | `src/gaia/astral-world.mjs:20-27,96-97,242`、`src/home/layout.mjs:15,83`、`scene-view.mjs:275`、`astral-scene.mjs:386-390,433-441`、`area-kinds.mjs:662` | 用 grep 搜不到重复的名称表；改注册表 label 后，星图和服务端照片两处都会跟着变 |
| 7.7 | **地块数超过 9 时也能用。** 锚点正则支持 `plot.1`–`plot.99`；天气阈值改为跟随实际地块数；同步修改文档。 | `astral-blueprint.mjs:405`、`garden-weather-ui.js:64`、`docs/ASTRAL-DESIGN.md:136` | 12 块地时第 10–12 块能锚定 |
| 7.8 | **预设与房主配色的优先级。** 房主用 `palette` 操作明确选过的配色，优先于预设的 paper、wall、fabric 三色，其余颜色仍用预设。删除 `ownerPalettes`，改由预设承担。在 ASTRAL-DESIGN 中补充：预设覆盖可以替换或新增摆件，但不能删除预设里的摆件。 | `astral-scene.mjs:213-220`、`area-kinds.mjs:173-177`、`room-presets.mjs:473-508` | 猫的房间选 blue 后，星屿里墙面和布艺变为蓝色系，其他预设元素保持不变 |
| 7.9 | **房间场景共享 defs。** 墙面 clipPath 和渐变放进共享 sprite，或按房间复用。补一个测试：多个房间同时显示时 defs 数量不增长。 | `astral-scene.mjs:235-241,273,371` | 新增测试通过 |
| 7.10 | **静态资源缓存收尾。** 重写后的 CSS/JS 正文和哈希按文件 stat 缓存，不再每次请求都重新计算。宠物素材改用同一套读取和 ETag 逻辑。 | `src/home/static.mjs:76-93`、`astral-pet-assets.mjs:100-110` | 第二次请求不再触发 sha256（打点或测试验证）；只剩一套缓存实现 |
| 7.11 | **零碎修复。** "新"标记在首次聚焦或下一次拓扑变化后消失；`workspace.js:726` 的天气名给默认值；`skins` 的键对照已知的家具 id、cropId 和设施 kind 校验，写错时报出明确错误；`app.mjs:354` 和 `social.mjs:540` 的 img 补上 lazy、async 和宽高；CSS 断点统一为变量（5.6 的遗留）。 | 同左 | — |
| 7.12 | **更正更新日志。** 把 #502 混入的两项桌面修复（心跳 roomEpoch、气泡测试计时）从「第六批」条目中拆出来，单独写一条。 | `CHANGELOG.md` | — |

## 批次 8：下线纸页（一）补齐入口，抽出星屿设施模块

这一批不删除任何纸页代码，只确保星屿能承接纸页的全部入口。

| ID | 任务 | 验收 |
| --- | --- | --- |
| 8.1 | **星屿补上小窝目录。** 「居民所在地」「往来管理」「桌面小窝设置」目前只在纸页菜单里（`index.html:167-171`、`app.mjs:866-878`），在星屿顶栏或场所功能中加入口。 | 不进纸页也能打开这三项 |
| 8.2 | **旧路由映射到星屿。** `#living` → `#place/living`；`#hall/N` → `#place/hall`（带页码）；`#room/<id>` → 该房主的房间地点；`#study/*` → `#place/study`（带 focus）；`?open=board\|guide\|intro\|works\|gifts\|letters\|edit` → 进入对应地点后自动打开相应功能。同时修改 `public/app.js:16`（`?view=board`）、`stories.mjs:564`、`stories.html:12`；删除「打开纸页小窝」的链接（`index.html:225,273`）。 | 每个旧书签都能落到星屿对应的位置，有重定向测试 |
| 8.3 | **抽出 `astral-facility.mjs`。** 把 `openAstralFacility`、阅读器、编辑器、保存逻辑和 projection 的需求从 `app.mjs` 移出；`#editor`、`#reader`、`#toast` 改由星屿自己的 DOM 承载；`paperElement` 移到中性的 dom helper；`interiors.css` 中星屿需要的选择器（礼物架、小册等约 28 处）迁到 `astral-world.css`。 | 星屿所有设施（留言板、小册、介绍、作品、礼物、信件、书架、布置空间）都不再加载 `app.mjs` |
| 8.4 | **编辑器去掉纸页说法。** 布置编辑器的功能已经与纸页对等，只改文案和缩略图，例如「隐藏这张纸片」改为「隐藏」。 | — |

## 批次 9：下线纸页（二）删除纸页

| ID | 任务 | 验收 |
| --- | --- | --- |
| 9.1 | **删除纸页前端。** 删除 `book.mjs`、`home-space/style.css`、`interiors.css`、`scene-decoration.mjs`、`app.mjs` 的剩余部分、`home-router` 中纸页相关的部分、`index.html` 的 `#paper-home` 和 `data-paper-style` 样式链接、`area-kinds` 中的纸页字段（paperLabel、paperHref、decorations.paper、usesPackagedPaperScene）、`renderPaperBoard`、home-preview 的页面三件套（app.mjs、index.html、style.css），以及 `static.mjs` 中对应的条目。**必须保留**：home-preview 的 catalog、templates、scene 和素材（桌面端会用），`paper-font.css`（stories 会用），`social.mjs`、`interiors.mjs` 中的面板，以及布局数据模型。 | `npm run verify` 通过；星屿所有功能的浏览器回归通过 |
| 9.2 | **删除服务端纸页渲染。** 删除 `scene-view.mjs` 中的纸页渲染分支和允许清单。`room_scene_view` 的 `style:"paper"` 保留一个版本的兼容：自动按星屿渲染，回执中注明 `style` 已统一。按「工具说明同步契约」同步工具说明（`tools/home.mjs:87,101,111`）和 tool-registry 测试。 | 角色传 `paper` 也能拿到星屿照片 |
| 9.3 | **整理测试。** 删除或改写 home-book、home-space、home-display、home-performance、home-preview、home-editor、home-letters、home-interiors、home-publishing 中纸页相关的用例；书签类用例改成重定向测试。 | CI 全绿 |

**必须兼容保留的部分**：scene-layout 存储格式（palette、objects 的各字段、astralBlueprint）、`validateLayout`、`layoutRevision` 和撤销、`home_layouts` 表及其迁移和导出，`room_scene_patch` 的 palette、object、reset-object 操作，`room_scene_read` 的 `effectiveScene`。

## 批次 10：改名与文档

| ID | 任务 |
| --- | --- |
| 10.1 | 「纸页小窝」统一改名为「**星屿小窝**」，涉及 `agent-form.js:261,891`、`dream-ui.js:25,493`、`index.html:59`，以及 CONFIGURATION、DORM-BOARD、DESKTOP-HOME、WINDOWS、AI-HOME、AI-INSTALL、GAIA-HABITAT 等文档。配置键不改名，只改界面文案。 |
| 10.2 | 代码中的 `route.paper` 和 `paperProjection` 改为中性名称，前后端同步修改。 |
| 10.3 | 改写 AI-HOME、AI-HOME-PREVIEW 文档和 README 截图（替换 paper-study.webp）；写 CHANGELOG，在其中说明旧书签会自动重定向、`style:"paper"` 进入兼容期。 |
| 10.4 | `room_scene_view` 的 `paper` 兼容别名过一个发布版本后再删除，不放在本批次。 |
