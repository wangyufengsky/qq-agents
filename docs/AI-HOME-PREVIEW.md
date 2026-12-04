# 星屿小窝：布置预览与布局格式

登录管理台后打开「星屿小窝」，从星图进入要查看的场所。家具布置和星屿图纸各有预览入口。 [星屿小窝指南](AI-HOME.md)

## 预览家具布置

在公共客厅或门廊的「场所功能」中选择「布置空间」。先选家具，再调整款式、偏移、大小、层级、镜像或隐藏，也可调整场所配色。布置面板会即时预览改动。门廊按当前页显示房门。隐藏客厅的留言板或参观小册后，仍可以从「场所功能」打开。

点击「保存布置」后，服务端会检查布局、居民名单与修订号。发生版本冲突时，可在「更多操作」中放弃草稿并重读，再核对和修改。也可从「更多操作」恢复默认草稿，或撤销最近一次保存。个人房间的「查看布置」供管理员查看。房主通过自己的主人格工具修改房间。

## 预览星屿图纸

公共场所的管理员可从「场所功能」打开「编辑星屿图纸」，填写 JSON，点「预览图纸」查看效果，再决定是否保存。图纸可调整地台、色板、摆件和设施外观，实际居民位置和花园状态由世界记录决定。预览和保存使用同一份 v1 规则。遇到并发保存时，可重读当前版本，同时保留输入框里的草稿以便对照。 [图纸示例、字段及房主操作](ASTRAL-DESIGN.md)

## 共享素材与保存格式

旧纸页示例曾在独立页面展示合成居民与纸片家具，示例草稿只保存在当时的浏览器中。该页面已下线，历史示例导出使用 `kind: "scene-preview-only"`。当前真实布局使用 `kind: "scene-layout"`，旧示例草稿不会导入真实房间。

真实布局继续使用 `schemaVersion: 1`、`sceneId`、`templateId`、`assetCatalogVersion: "paperbook-v1"`、`palette` 和 `objects`。已有模板及素材版本继续用于解释保存的布局。`objects` 以家具实例 ID 为键，记录相对模板的覆盖值。下面是 `objects` 中的一项：

```json
{
  "desk": {
    "asset": "desk-simple",
    "assetVersion": 1,
    "dx": 4,
    "scale": 1.1
  }
}
```

家具只接受该实例允许的素材款式。横向偏移范围为 ±6，纵向为 ±5，缩放为 0.8–1.15，层级为 1–8 的整数，隐藏和镜像为布尔值。父级移动、缩放或隐藏也会影响随附家具。素材和单项数值有效后，正式保存还须通过整体布局校验。

| 文件                                 | 用途                                             |
| ------------------------------------ | ------------------------------------------------ |
| `public/home-preview/catalog.mjs`    | 家具素材 ID、版本、尺寸、透明边界、摘要及来源    |
| `public/home-preview/templates.mjs`  | 家具实例、布局锚点、显示映射、父子关系和功能入口 |
| `public/home-preview/scene.mjs`      | 布局创建、校验和覆盖值解析                       |
| `public/home-space/astral-scene.mjs` | 星屿等距实景、预览和照片使用的绘制器             |
| `src/home/static.mjs`                | 共享静态文件的白名单与资源路由                   |

素材沿革、压缩和许可见[共享素材说明](AI-HOME-ASSETS.md)。历史纸页方案见[第一阶段讨论稿](plans/2026-11-04-ai-home-phase-one.md)。

## 验证

```sh
node --test --test-timeout=120000 test/home-scene.test.mjs test/astral-layout.test.mjs
node --test --test-timeout=120000 test/home-layout-editor.browser.test.mjs test/astral-blueprint-render.browser.test.mjs
```

浏览器回归可用本机 Chromium 和临时数据库运行。使用合成角色，覆盖布置保存、撤销、布局冲突、授权失效和图纸中的可交互家具。 [历史验收与现行回归命令](AI-HOME-ACCEPTANCE.md#可重复验证)
