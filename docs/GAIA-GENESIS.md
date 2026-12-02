# Genesis 独立世界运行指南

独立 Gaia 世界提供一个本地运行入口。新世界包含相连的私有房间及公共花园。旧世界已有的花盆、植物、动作和经历随其身份保留。只有原测试植物专用的生长规则退役。能够核对为无人使用的测试花盆和植物归入世界历史，不再出现在居民的可操作对象中。有居民照料、实际观察或其他持久引用的植物转入统一生态到期队列，保留原来的 ID、阶段、水分、未完成的截止时间及因果引用。单独的世界副本缺少个人库时，仍有居民历史的盆栽按可能已有经历处理。世界库升级到 schema 8 以保存统一生态规则，个人记忆库仍是 schema 12。需要由旧版运行器接管时，使用升级前同切点的成对备份。阶段背景与数据契约见 [Genesis 设计](plans/gaia-genesis.md)。

已迁入统一世界的部署以原部署根目录作为管理命令的输入，启动器负责选定活动代次。正式搬家使用[统一世界升级和恢复](MIGRATION.md#gaia-统一世界升级)；以下初始化示例用于独立的新世界。

桥接运行时已经计入园艺活跃时间的日历任务，独立运行器会按原到期顺序接着结算。独立运行器推进世界时，不会额外增加园艺活跃时间。

## 初始化并运行

从仓库目录使用 Node.js 24+。按[贡献指南](../CONTRIBUTING.md#开发环境)安装依赖后，选定一个私有目录，执行下列命令。目录中的 `gaia.sqlite` 是该世界的权威数据。命令通过本机文件访问权限授权，运行期间可以关闭 QQ、模型和浏览器。

```sh
node src/gaia/cli.mjs init --data ./private-gaia
node src/gaia/cli.mjs run --data ./private-gaia
```

只有 `init` 创建目录或数据库。运行器在前台每秒检查到期规则并继续推进。收到 SIGINT 或 SIGTERM 后会关闭数据库。单次命令在标准输出写一行 JSON。运行器在启动、停止、有规则提交、追赶状态变化或重试恢复时写 JSON 记录。错误写到标准错误，只报告稳定分类。调度出错时保留待处理规则，退避后重试，退避最长 30 秒。

宿主和独立运行器对同一个世界文件使用同一条到期队列。原生规则、社会活动、场景提案和已安装世界包的到期任务由同一个 SQLite 事务按批提交。较早的到期时间优先，同一时间按任务类别和标识排序。一个时间点内的任务可能需要多批处理。此时即使 `backlogMs` 为零，`backlogged` 仍为真。会修改世界状态的新角色动作可能收到 `GAIA_BACKLOG_PENDING`，可在追赶后使用原请求标识和参数重试。

宿主启动时打开世界并结算到期规则。没有绑定居民、角色休息或 QQ 处于隔离模式时，世界仍运行。居民离开时中断其在场照料并退出作客位置，自己的化身、物品和经历保留。社会活动与邀请继续使用各自的到期规则。若退出后暂时无法读取世界库，需要待库恢复并完成退出处理后才能重新加入。独立运行器使用指定世界目录。如需冻结经过时间，先使用持久暂停命令。

## 查看事件和控制植物

在另一个终端读取快照和已提交的事件。分页时用上页最后的事件序号作为 `--after`，下页从该序号之后开始。默认读取最多 100 条。

```sh
node src/gaia/cli.mjs status --data ./private-gaia
node src/gaia/cli.mjs events --data ./private-gaia --after 0 --limit 10
```

水分变化、暂停和恢复都需要请求 ID。原请求回执丢失时，用相同 ID 和相同参数重试。新操作用新 ID。世界包含从 Genesis 转入生态的盆栽时，可从 `status` 读取植物当前版本，并在下例中替换 `1`。版本冲突时重读后按需提交新请求。

```sh
node src/gaia/cli.mjs set-moisture --data ./private-gaia --request-id dry-1 --expected-version 1 --moist false
node src/gaia/cli.mjs pause --data ./private-gaia --request-id pause-1
node src/gaia/cli.mjs resume --data ./private-gaia --request-id resume-1
```

暂停作为持久状态保存，恢复后继续处理暂停前积压。直接关闭运行器只停止执行。未显式暂停的世界再次启动时按墙钟高水位分批补算停机期间的逻辑时间。遇到墙钟回拨时等待时间追上高水位；进程故障时，待处理记录和已提交游标可从快照核对。

## 备份和恢复

使用仓库的 SQLite 在线备份命令创建一致快照。恢复到一个新建的私有目录，先读取并核对状态、事件及逻辑时间。

```sh
node scripts/backup.mjs --source ./private-gaia/gaia.sqlite --destination ./genesis-backup.sqlite
mkdir ./private-gaia-restore
node scripts/backup.mjs --source ./genesis-backup.sqlite --destination ./private-gaia-restore/gaia.sqlite
node src/gaia/cli.mjs status --data ./private-gaia-restore
node src/gaia/cli.mjs events --data ./private-gaia-restore
```

独立世界首次执行 `init` 时，在目录中记录世界 ID 和规范路径。若在登记完成前硬退出，确认原进程已结束后在原目录重试 `init`。已经写入登记文件时，重试会沿用登记的世界 ID。即使 SQLite 已完成 WAL 设置、尚未创建表，重试也可继续。普通运行、写入和包安装校验该记录。移走的单库、旧版无登记的独立库和脱离控制根的冷备可用 `status`、`events` 只读核验。已安装的世界通过原控制根维护。保留独立世界原目录及其中的 `standalone-world.json`，恢复其写入时应恢复到原权威位置，并确认原运行器已经停止。两份数据库会保留相同世界标识。将恢复目录选作权威前，停止使用原目录的运行器。已关联其他持久消费者的世界需要按对应阶段的协议恢复到一致切点，并核对事件游标。

验收及故障演练记录见[Genesis 验收](history/gaia-genesis.md)。
