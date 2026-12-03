# 星屿前端优化计划

本计划覆盖星屿世界（`public/home-space/`）的星图、岛屿、居民房间、客厅、门廊、书房，花园（`public/garden-*`、`public/garden-art/`），以及后续扩建区域。审查基线为 `main@8fe3c37a`，行号以该版本为准，实施前应先核对。

每个批次单独走一个 PR，流程按 AGENTS.md 执行。批次内的任务可以并行开发，但必须一起验收、合并。

## 已确认的决定

| 事项 | 决定 |
| --- | --- |
| 标签页隐藏或网络抖动时清空页面 | **不是**有意的隐私设计，改为保留现场 |
| 静态资源 `cache-control: no-store` | **可以**改为缓存（HTML 和 API 仍保持 no-store） |
| 房间主题 | 鱼「潮汐观测室」、猫「日光猫阁」、龙「星穹宝库」三套设计已定稿，作为内置预设落地（批次 4） |
| 个人房间布置权 | 仍归房主。预设只是可选项，不自动覆盖已有图纸 |

## 原则：可用性优先

- 每个批次都要带来用户能感知的改进，并附浏览器截图作为验收证据。
- 只在真正的边界做校验：HTTP 输入、鉴权、图纸校验、用户表单。内部模块之间信任数据契约。
- 失败要能被看见：给出可见提示加一次重试，不要层层兜底把故障吞掉。
- 规则只保留一份：同一规则不在多处复制，新增区域只改注册表。
- 已有的安全和权限边界不放宽（管理员令牌、Host/Origin、房主权限、受保护工作等）。

---

## 批次 1：速效修复（低风险）

| ID | 任务 | 位置 | 验收 |
| --- | --- | --- | --- |
| 1.1 | **字体瘦身。** 手写字体文件 `paper-nest-hand-v1.530.woff2` 约 8 MB。用 `pyftsubset` 生成常用字子集（通用规范汉字 3500 字、ASCII、常用标点），或按 `unicode-range` 拆成分片；生僻字回落到楷体。去掉 `interiors.css` 里的 `body, body * { font-family: … !important }`，手写体只用在标题、卡片正文和书页。`stories.css` 和 `interiors.css` 合并为同一个字体族名。`src/home/static.mjs` 不再每次请求同步读取 8 MB，改为流式读取或内存缓存。**先核对字体许可**（NOTICE.md 和 `docs/SOURCES.json`）：如果是 OFL 且带保留字体名，子集要改名。 | `public/home-space/interiors.css:1-22`、`stories.css:1-4,56-62`、`src/home/static.mjs:100-110` | 纸页模式首屏字体传输 ≤ 1.5 MB；常见中文显示手写体；生僻字正常回落，不出现豆腐块 |
| 1.2 | **切换标签页和网络抖动时保留现场。** 页面隐藏时只暂停轮询和动画，不清空 DOM。回到前台后在后台重新校验，只有 401/403 或租约失效才清空。一次轮询失败只显示一条"连接不稳"提示，连续失败 3 次或租约过期才隐藏页面。路由、滚动位置、打开的面板和草稿都要保留。 | `astral-world.mjs:1226-1236,914-958`；`app.mjs:203-207,1726-1729,1739-1778` | 切走 30 秒再回来，页面不闪、不回到门页；断网后出现提示，恢复后自动消失 |
| 1.3 | **静态资源走缓存。** `*.webp`、`*.woff2` 和 `garden-art` 美术：给 URL 带上构建版本（`framework-build.json` 中的提交号或内容哈希），并设 `max-age=31536000, immutable`。JS、CSS：用 ETag 加 `no-cache`（协商缓存），因为 ES 模块之间是相对导入，无法逐个加版本号。HTML 和 API 保持 `no-store`。可选：给 JS、CSS、JSON 加 gzip 或 br 压缩。 | `src/server.mjs:383-391`（以及 335-337）、`src/home/static.mjs:76-77` | 第二次加载时，美术返回 200 (memory/disk cache)，JS 和 CSS 返回 304；HTML 和 API 每次都是新的 |
| 1.4 | **花园设置防丢失。** 设置面板有改动（dirty）时，浇水、收成和刷新都不重建设置表单。操作完成后只重绘受影响的地块、详情和页头，参考现有的 `updateSection` / `selectPlot` 写法。离开页面时，如有未保存改动，弹出确认。 | `public/garden-ui.js:204-208,294-295`；`garden-art/workspace.js:1350-1382,1554-1585` | 设置改到一半时浇一次水，改动仍在 |
| 1.5 | **扩建岛有类型、位置稳定。** `kindLabels` 增加 `island: "公共星屿"`。没有图纸的扩建岛，以 id 作为种子，从地台、配色、装饰组合池中确定性地挑选外观。坐标改为稳定分配：优先由服务端保存，否则按 id 哈希出螺旋位置，新增岛屿时不再整网格重排。首次出现的岛加一个"新"标记，并通过 `announce` 播报。 | `astral-world.mjs:52-59,168-215,419,1190`；`astral-scene.mjs:317-325,383-384`；`src/gaia/astral-world.mjs:236,355` | 新建一座岛后，其他岛不移位；三座无图纸扩建岛外观各不相同；目录里显示副标签 |
| 1.6 | **零碎修复。** 去掉重复的 `hashchange` 监听（`astral-world.mjs:17,1215`）；动态 `import()` 失败时给出提示和重试，而不是出现未处理的 rejection（`astral-world.mjs:456,756,1178`；`garden-ui.js:353-356`）；页头的 `state.weather.name` 缺失时给一个默认值（`workspace.js:1279`）。 | 同左 | 断网后点设施有可见提示 |

## 批次 2：刷新与性能底座

| ID | 任务 | 位置 | 验收 |
| --- | --- | --- | --- |
| 2.1 | **统一轮询调度器。** 星屿世界和 app.mjs 共用一个调度器，各自注册需要的数据源，避免两套轮询叠加。服务端为 `/api/gaia/astral-world` 和 `/api/home/overview` 返回 `revision` 或 ETag，数据没变时回 304，前端只在 revision 变化后才拉取 scene 和 content。 | `astral-world.mjs:1237`、`app.mjs:1739-1778`，以及服务端对应路由 | 空闲时每 10 秒最多 1 个请求，且返回 304 |
| 2.2 | **分层增量渲染。** 世界快照拆成三层分别比对：拓扑（places 的 id/kind/parent、edges、blueprintRevision）、当前地点、居民与留言。拓扑变化才重建星图；只有当前地点变化才重绘地点页；居民和留言就地增量更新。焦点、滚动位置和桌宠动画都不重置。 | `astral-world.mjs:377-449,527-893,996-997` | 居民走动时星图 DOM 不重建（用 MutationObserver 计数验证），焦点保持 |
| 2.3 | **内容面板增量更新。** 按 slot 和 itemRevision 更新，不再整块 `replaceChildren`。 | `app.mjs:729-744` | 阅读中收到新留言，滚动位置不跳 |
| 2.4 | **平移、缩放、拖动更流畅。** pointermove 和 wheel 用 rAF 合并；拖动时加 `will-change: transform`；拖一个岛时只更新这座岛和它连着的航线；岛屿阴影改用预渲染的椭圆，不再用 drop-shadow 滤镜。 | `astral-world.mjs:339-375,1063-1118`；`astral-world.css:203-251` | 30 座岛时拖动不掉帧（Performance 面板没有长任务） |
| 2.5 | **花园自动刷新，作物美术共用一份。** 管理台花园页在页面可见时每 30 秒刷新一次，离开页面时清理定时器。从 `art.js` 导出 `gardenPlantArt(plant) → {file, size, soil, label}`，管理台和星屿共用，统一作物名称和土壤湿度的表现。 | `garden-art/art.js:111-140`；`astral-scene.mjs:471-491`；`astral-world.mjs:847`；`app.js:880` | 两边对同一株作物显示的名称和图片一致 |

## 批次 3：扩展底座（区域注册表）

| ID | 任务 | 位置 | 验收 |
| --- | --- | --- | --- |
| 3.1 | **`area-kinds` 注册表。** 新建一个共享模块，格式为 `{kind: {label, surface, palette, furniture, actions, residentSlots, panels, openParams, route, decorations}}`，并收拢所有设施别名（craft 的几种写法等）。`astral-world.mjs`、`astral-scene.mjs`、`app.mjs`、`scene-decoration.mjs` 都从这里读取，删除原来各自写死的分支。如果服务端有需要，也读同一张表。 | world：`52-59,82-129,589`；scene：`17-103,289-300,386-394,419-426,527-531`；app：`20-60,230-257,427-434,1429-1433,1783-1786`；`scene-decoration.mjs:16-53`；`home-preview/templates.mjs:18-113` | 新增一种测试区域（例如 `observatory`）只需改注册表加一个美术部件，再加一条测试 |
| 3.2 | **花园数据驱动。** 地块数和居民站位从数据推算，不再写死 9 块地和 2 个站位。作物和事件清单（含 `art`、`stages`、`harvestStages`）由服务端在花园状态中下发；美术缺失时回落到 `crop.art ?? "generic"`。API 路径和标题按 `gardenId` 参数化，先支持默认花园，为第二座花园留好接口。 | `garden-art/art.js:7-79`、`stages.js:10-34`、`workspace.js:104-117,1264-1279`、`garden-weather-ui.js:1-23,278-292`、`astral-scene.mjs:104-107,461` | 管理员新增的作物能显示通用美术和阶段名；地块数改为 12 时两边都能正常渲染 |
| 3.3 | **SVG 图元共享。** 填色改成 `var(--astral-*)`，调色板放到场景根节点的 style 上；图元生成一次全局 sprite，多个场景共用。 | `astral-scene.mjs:15,116-135,305-313` | 星图上 20 座岛时，defs 中的节点数基本不随岛屿数增长 |

## 批次 4：图纸能力与房间主题预设

图纸格式保持 v1 向后兼容，旧图纸必须仍能通过校验并正常渲染。按 AGENTS.md 的「工具说明同步契约」，要同步更新 `astralDesignGuide`、`docs/ASTRAL-DESIGN.md` 和 `room_scene_*` 工具说明。

| ID | 任务 | 验收 |
| --- | --- | --- |
| 4.1 | **墙面坐标系。** 摆件可选 `surface: "floor" \| "wall-left" \| "wall-right"`。墙面使用 `at: [t, h]`，其中 t 取 0–1（从内角到前端），h 取 0–46（离地高度），由渲染器负责斜切。 | 文档里的示例：一幅挂画只需一行摆件 |
| 4.2 | **内置参数化纹样部件。** 包括 `wallpaper-stripes`、`wallpaper-dots`、`wall-stars`、`wainscot`、`bunting`、`window-light`、`floor-caustics`、`rope-molding`，颜色全部跟随色板。 | 用这些部件重写三套主题后，每份图纸 ≤ 8 KB |
| 4.3 | **`skins` 支持房间家具。** 支持 bed、desk、shelf、rug、lamp、window、curtains、plant 等 id。换外观后，原有的点击动作（作品、介绍、信件、返回）保持不变。 | 能把床换成吊床，点击书架仍能打开作品 |
| 4.4 | **受控的预置渐变。** 提供 `$glow-warm`、`$glow-cool` 等少量预置渐变，不开放任意 SVG。 | 窗光可以用渐变来画 |
| 4.5 | **主题预设。** 三套主题落地为内置预设，并在注册表中登记。图纸新增可选字段 `preset`。没有图纸的房间按 ownerArt 显示对应预设，替代原来的 `ownerPalettes`；房主可以在预设基础上继续修改，也可以改用纯图纸。 | 鱼、猫、龙的房间默认就是新主题；已有自定义图纸的房间外观不变 |

三套主题的设计要点（实现时以设计稿为准）：

- **潮汐观测室**：下段深海色护墙接浪花波峰，绳纹线脚；墙上有气泡和潮汐线。左墙挂渔网、海星、贝壳，以及黄铜舷窗；右墙挂潮汐图卷轴和玻璃浮球。地面有焦散光纹和沙色地垫。摆件包括潮汐缸、灯塔落地灯、珊瑚盆景、浪花坐墩和船锚。
- **日光猫阁**：右墙竖条纹，左墙波点，奶油色护墙板，顶部挂垂坠彩旗。墙上有猫脸挂钟和两幅小画（小鱼、猫爪）。地面有窗光、猫爪印和条纹地垫。摆件包括猫爬架、藤编猫窝、毛线球、饭碗、晒太阳窗台和猫草。
- **星穹宝库**：墙面上段是夜空，向下过渡到暮色，有星座连线和新月；下段是暗木护墙板配金色腰线。右墙挂盘龙卷轴，左墙挂纸灯笼。地面是黄铜星图圆盘，原有地毯作为圆心。摆件包括宝藏堆、紫晶簇、黄铜星仪、蜡烛和卷轴瓶。

## 批次 5：体验与无障碍

| ID | 任务 | 验收 |
| --- | --- | --- |
| 5.1 | **星屿花园岛就地操作。** 地块上显示缺水、可收成、有便签三种徽标（复用 `gardenPlotStatus`）。点地块弹出轻量浮层，复用 `gardenPlotDetail` 和现有的 `compact` 模式，可以直接浇水、收成，不必跳出星屿。 | 不离开星屿就能浇水 |
| 5.2 | **触屏手势。** 支持双指缩放和双击放大。 | 手机上可以缩放 |
| 5.3 | **无障碍基础。** 尊重 `prefers-reduced-motion`；SVG 按钮有可见的 `:focus-visible` 样式；岛屿的 aria-label 包含类型和居民数；岛屿之间可用方向键移动焦点；花园导航改为 tablist/tab，状态播报不再先清空再写入。 | 只用键盘能走完一圈；axe 没有严重问题 |
| 5.4 | **状态反馈。** 加载时用骨架屏或 `aria-busy`；房间副标题显示房主离线或暂停；阅读器支持点遮罩关闭；空世界时引导去扩建。 | 各类状态都有可见提示 |
| 5.5 | **花园资源按需加载。** `garden-weather-ui.js` 和 `art.css` 只在进入花园时加载；`<img>` 加上 `loading="lazy"`、`decoding="async"` 和宽高。 | 首页不再请求花园资源 |
| 5.6 | **移动端。** 断点统一成 CSS 变量；触控目标 ≥ 44px。 | 375px 宽度下没有横向滚动 |

## 批次 6：结构整理

| ID | 任务 |
| --- | --- |
| 6.1 | 把 `openWorld`（约 980 行）拆成 camera/gesture、map-render、place-render、admin-chat、data-sync 五个模块。 |
| 6.2 | 把 `app.mjs` 拆成 api/lease、router 和面板注册表（`{title, mount(root, ctx) → dispose}`）；状态重置收敛到一个 `disposeReader()`。 |
| 6.3 | 加一条 lint 规则，禁止新增未转义的 `innerHTML`；整理死代码。 |

这一批不改变行为，以现有的浏览器测试全部通过为验收标准。
