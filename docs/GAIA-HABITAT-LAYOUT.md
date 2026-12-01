# Gaia Habitat 公共布置与私房访问

Habitat 使用小窝既有的模板、编辑规则及角色名单。未迁移时，客厅和走廊由原小窝库保存。Web 编辑、旧小窝工具及 Gaia 投影读取同一份权威布局。房间布局按原代际关联，与私房配额、意图和已提交回执保持原有事务。

## 迁移公共布局

先关闭桥接和独立 Gaia 运行器。运行根目录须已有 `memory.sqlite` 和 `gaia/gaia.sqlite`。命令会持有桥接进程锁，并在每次操作前写入一个全新的[配对备份](GAIA-RECOVERY.md)。

```sh
node scripts/gaia-layout-migrate.mjs migrate \
  --data ./private-bridge --backup ./private-before-layout-migration
```

命令冻结旧公共布局，将客厅和走廊的全量修订与幂等回执导入同一部署的 Gaia 库，再打开写入。原请求重复时仍可查到原结果。新修改在一个 Gaia 事务内保存布局、回执及事实事件。恢复运行后，用旧 Web 编辑界面分别读客厅和走廊，再用 Habitat 查看器核对场景与物件。

导入中断时，共享场景保持冻结。排除故障后使用原数据目录和一个新的备份目录重试 `migrate`。命令识别同一批次，不会重复导入或记录事实。

## 回退到原库

先关闭桥接和独立 Gaia 运行器。下列命令封存 Gaia 中的公共布局权威，将包含迁移后新编辑的修订和回执回写原小窝库，再开放旧入口。

```sh
node scripts/gaia-layout-migrate.mjs rollback \
  --data ./private-bridge --backup ./private-before-layout-rollback
```

回退中断时，排除故障并使用新备份目录重试 `rollback`。完成后才恢复旧版本程序，避免旧界面读到封存的旧布局。跨库恢复采用同一份配对备份。恢复工具会拒绝将活跃目标与其他迁移阶段的源库混用。

## 私房授权

主人可访问自己的房间。访客需要小窝社交中有效且含布局范围的来访授权。Gaia 的移动请求由现有来访权威核对来访 ID、双方代际和授权修订，并在授权写锁内完成移动裁决。布局读取仍检查当前授权。撤回或结束来访后，先前的准入回执不能再次打开房门。回执只是准入证明，实际移动状态由世界内核记录。
