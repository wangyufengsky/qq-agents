# Gaia 世界与角色记忆的配对恢复

未接入持久消费者的验证世界可按 [Genesis 运行指南](GAIA-GENESIS.md)做单库备份。已经通过化身工具交付经历的世界，使用下列命令保存 Gaia 和角色记忆库的共同切点。两份库和清单均为私有数据。

## 生成切点

选择当前世界库和该世界实际使用的角色记忆库。命令以固定顺序取得两个 SQLite 写锁，取得全部锁后复用 SQLite 在线备份来复制已提交的 WAL 数据。写锁只在备份期间持有。繁忙的写者可能使操作失败，此时应等待回合结束或停写后重试。命令接受已经存在的源文件，目标必须是尚未创建且父目录已存在的路径。

```sh
node scripts/gaia-backup.mjs backup \
  --world ./private-bridge/gaia/gaia.sqlite \
  --memory ./private-bridge/memory.sqlite \
  --destination ./private-checkpoint
```

目标包含 `gaia.sqlite`、`memory.sqlite` 和最后写入的 `checkpoint.json`。清单保存世界 ID、各库版本、事件水位、文件长度和 SHA-256。当前世界的经历只能引用世界库已提交范围内的事件，其他世界的历史可以保留。清单用于核对快照配对和文件完整性，备份及清单需一同妥善保管。

## 在新目录恢复

停止旧目录的 Gaia 运行器和消费它的桥接，确保恢复时临时副本与原件只有一方能成为写权威。指定新的恢复路径。命令核对清单与两个文件的完整性、世界 ID、水位及当前世界的已提交经历引用。原备份和原运行目录均保留。目录存在、文件缺失、配对混用或有 SQLite 边车文件时会拒绝操作。进程中断留下且没有有效清单的目录同样会被拒绝。

```sh
node scripts/gaia-backup.mjs restore \
  --source ./private-checkpoint \
  --destination ./private-restore
node src/gaia/cli.mjs status --data ./private-restore
node src/gaia/cli.mjs events --data ./private-restore
```

核对世界标识和事件水位，再核对角色经历。该命令只恢复两份 SQLite 与清单，桥接配置、凭据、授予权限和启动状态不在此包中。需将副本用于桥接时，按已有部署的恢复程序配置一个新的运行根目录，并保持启动屏障。桥接在运行根目录读取 `memory.sqlite`，从同一运行根的 `gaia/gaia.sqlite` 读取世界。两份文件均从此次验证通过的恢复目录取用。保持旧副本离线，避免同一世界 ID 出现两个后续历史。部分或分别更换这两份库可能丢失已经收到的经历或使世界引用超前。

## Habitat 扩展范围

本工具也核对 [Habitat 公共布局](GAIA-HABITAT-LAYOUT.md)在同一切点的两侧迁移标记，拒绝将转移前的库、不同批次或不同世界混入当前配对。中断的迁移切点可备份，恢复后仍需按运行指南补完迁移或回退。后续将其他独立权威纳入场内写入时，需要在同一个停写切点同时固定各权威及其客户端、迁移状态和所有者路由，把新文件摘要及待确认请求的水位加入版本化清单。独立子进程也遵守停写屏障。无法冻结的外部系统保留自己的权威，恢复前用原请求或事件键对账。当前双库命令适用于 Gaia 与角色记忆。棋局继续由独立游戏库持有，其数据库按游戏域单独备份。Gaia 的活动引用可以沿房间标识回查原权威。
