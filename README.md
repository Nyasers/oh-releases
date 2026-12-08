# OH Releases

一个 Hana v2 App，订阅 [HanaAgent](https://github.com/liliMozi/openhanako) 的 Release。新版本出现就发系统通知，在独立卡片里逐版展示更新内容与可下载资产，还能把安装包自动传到 QQ 群。整条链路不需要 Agent 参与，也不依赖 GitHub API 配额。

## 它做什么

- **订阅**：定时读 `releases.atom`（带 ETag，未变化时 304 零字节），按 tag 去重判断是否新版
- **回填**：首次运行从 tags 分页往回抓历史版本，遇到没有 digest 的断口继续往前找接续点
- **展示**：一张整页卡，顶部切“版本 / 设置”；版本视图左侧版本列表，正文区是变更条目，右侧是安装包 / 压缩包 / 清单三组资产
- **下载**：身体的下载模块维护一个全局连接池，断点续传、分片并行、进度回传，下完按官方 sha256 校验；下载源是一份模板列表（官方 CDN 与 GitHub 固定，其余自加），竞速选快的
- **下载页**：主页第三个视图，实时看总速度、连接占用、每个任务的进度；支持暂停、继续、取消，连接数按 2 的幂调节
- **发到群**：新版本入库后，把勾过的安装包传到指定 QQ 群的文件里，再在群里发一句话。走 [HanaMilky](https://github.com/Nyasers/hana-milky) 的 `app:hana-milky/call` 服务，装包本身由本 App 自己下（镜像、续传、sha256 校验都在这一条路上）
- **未读提醒**：库里有没看过的版本时，卡片页按钮与页内“版本”标签各带一颗点；停在最新一版就算看过

## 目录

```
manifest.json          App 声明：权限、卡片
assets/icon.svg        身份图标
src/app.js             壳：路由代理、定时计划、通知、卡片状态点、事件分发
src/lib/body-client.js 壳到身体的通道（runtime.fetch / 端口 / 就绪 / 身份核对）
src/lib/host-endpoint.js 壳侧问协议端入口（跨 App 服务）
src/lib/host-schedule.js 壳侧定时计划（建 / 改间隔 / 体检 / 清残留）
src/lib/chrome.js      卡片按钮上的未读点
src/lib/store.js       node:sqlite 存储（WAL，data.db；唯一的写者）
src/lib/upstream.js    GitHub 读取：atom、tags、expanded_assets
src/lib/backfill.js    历史回填与断口接续
src/lib/poll.js        轮询、附件抓取、通知文案
src/lib/unread.js      未读计数、已读锚点
src/lib/settings.js    设置项定义、默认值与校验
src/lib/download.js    下载源模板与地址拼装（纯函数）
src/lib/jobs.js        回填与下载的任务账簿
src/lib/group.js       与协议端打交道（状态 / 群列表 / 上传 / 发消息）
src/lib/group-push.js  发群编排：本地拿文件 → 入队 → 轮询 → 群里说一声
runtime/service.mjs    身体入口：HTTP、就绪标记、信号收尾
runtime/body.mjs       身体：库、轮询、下载编排、发群、对外事件
runtime/downloads.mjs  下载会话与任务状态
runtime/milky.mjs      协议端动作队列（长任务先收下、回头查）
runtime/pool.mjs       进程级连接池（跨任务共享）
runtime/downloader.mjs 下载器本体（单任务分片执行）
ui/                    主页（版本 / 下载 / 设置三个视图）
ui/assets/cover.svg    卡片封面
scripts/               构建、打包、检查、模拟测试
vendor/                App SDK 的 tgz（构建期依赖，故入库）
```

## 壳与身体

一个 App 两个进程。`bin/app.mjs` 是壳：只做宿主集成——路由代理、定时计划、通知、卡片状态点。`runtime/service.mjs` 是身体（跑在 local-machine 受管运行时里）：库、轮询与回填、下载编排、发群、协议端动作。

三条理由：

- 库只有一个写者。壳若也开一份 `data.db`，页面看到的与真在跑的就成了两套状态。
- 壳的出站受 `network.allowedHosts` 约束，而镜像源是用户随手加的；身体不受这份约束。
- 宿主资源（定时计划、通知、卡片 chrome）只有壳能碰，而身体每次 App 重载都会换进程。

两边的通道：

- 壳 → 身体：`ctx.runtime.fetch`，单次上限 30 秒。所以长活（下载、发群、回填）全在身体里跑，壳只取结果。
- 身体 → 壳：App 任务。壳注册 handler `hana-milky-endpoint`，身体用一次性计划（`runAt`）把它叫起来、从计划的 `lastResult` 取 `{url, token}`。实测 `tasks.create({handlerKey})` 只会造出一条永远 `running` 的任务，handler 一次都不会被叫。
- 身体 → 壳（事件）：写进库里的 `events` 表，壳每两秒取一次，转成系统通知、卡片点与 `appEvents`。落库是为了跨重启不丢——身体重载时“新版本已入库”不该悄悄消失。

## 开发

```sh
pnpm install
pnpm run check          # 语法/import/manifest 检查 + 构建
pnpm run test:backfill  # 回填与断口逻辑（离线，打桩上游）
pnpm run test:download  # 下载器逻辑（离线，打桩文件与网络）
pnpm run test:source    # 下载源地址拼接与设置兼容（离线，纯字符串）
pnpm run test:group     # 发群编排（离线，假 sdk 扮 HanaMilky）
pnpm run pack           # 产出 releases/oh-releases-v0.1.0.zip
pnpm run install:local  # 装进本机宿主
```

`dist/` 与 `releases/` 是构建产物，不入库，每轮由 `scripts/build-app.mjs` 重建。

一次性的探针脚本、临时截图、代理进程日志一律写到仓库里的 `.tmp/`，用完删掉。

写进 App 数据目录的名字另有一套：`app-data/<appId>/.runtime-tmp` 是宿主为受管运行时
建的子进程 TMPDIR，不归 App 管；`app-data/<appId>/downloads` 是本 App 的默认落点。

## 运行时权限

`manifest.json` 的 `capabilities` 只留实际调用的：

| 权限 | 用途 |
|---|---|
| `app/tools.expose-to-model` | 向模型暴露“检查更新”“列版本”两个工具 |
| `app/events.emit` | 把入库、下载进度、未读、发群进度推给页面，页面不用自己轮询 |
| `app/tasks.manage` | 定时轮询计划（没这个权限计划不会触发） |
| `app/services.call` | 问 HanaMilky 的协议端入口、发群文件 |
| `app/notifications.show` | 新版通知，只收 `{title, body}` |
| `app/runtime.execute` | 启动任何受管运行时的前置条件 |
| `app/runtime.local-machine` | 下载器要脱离文件系统隔离，才能写任意目录（不限 dataDir） |
| `app/runtime.network` | 下载器的出站请求（不受 `network.allowedHosts` 约束） |
| `app/resources.read` | 设置页的“选择”调用 `hana.resources.pick` 选下载目录 |

## 下载源

一份列表。官方 CDN 与 GitHub 恒在列表里，不可删；下面是用户自己加的镜像模板
（`settings.mirrors`，最多 4 个）。四条都写成模板，走同一个展开函数：

| 源 | 模板 |
|---|---|
| 官方 CDN（固定） | `https://dl.openhanako.com/${tag}/${asset}` |
| GitHub（固定） | `https://github.com/${owner}/${repo}/releases/download/${tag}/${asset}` |
| 镜像（可增删） | 任意模板 |

镜像只有一种写法：带占位符的完整地址，不再支持“只填前缀然后自动拼路径”。

- 可用 `${tag}` `${asset}` `${owner}` `${repo}` `${host}`，`${tag}` 与 `{tag}` 两种花括号
  写法都认。`${host}` 是 `github.com`，需要写官方那几段时用它。
- 写错占位符名、或者一个占位符都没写，都会在保存时被拒，不会等到下载才失败。
- 旧库里存的纯前缀会自动升成等价模板：前缀后面接
  `${host}/${owner}/${repo}/releases/download/${tag}/${asset}`，展开结果与原来一致。
- 镜像域名不写进 `network.allowedHosts`：竞速与下载都在常驻服务的 `local-machine`
  运行时里跑，那条路不受主机白名单约束，用户加什么镜像都不用改清单。

官方 CDN 的目录布局与 GitHub 不同：一个版本一个目录，没有 owner/repo 那两段，
所以它不能按“前缀 + GitHub 路径”拼，但可以写成一份模板——上面那两条内建的就是。
目录里放的是这个版本的完整发布产物，`SHA256SUMS.txt` 与 GitHub 上记录的 sha256 一致。

官方下载页（`openhanako.com/download`）也是这个顺序：页面上的 `href` 写 GitHub
作为无 JavaScript 时的降级路径，页脚脚本再把它改写成
`https://dl.openhanako.com/<tag>/<asset>`。

**CDN 的覆盖范围是 v1.0.0 起的全部版本，beta 通道也在里面**：实测 100 个 tag 里
25 个 v1（含 `v1.6.9-beta`、`v1.5.98-beta` 这些）全部 200，v0.x 全部 404。这个边界由
发布流程决定，以后可能变，所以不拿它当配置写死，而是让竞速自己判断：CDN 上没有
这个版本时样本拉不回来，自然排到后面。

## 竞速

同一个文件会把列表里的源一起比一遍带宽，按快慢排成队列，下载按序尝试（最多两条）：

竞速跑在常驻下载服务里，用它下载时同一套 http 栈，四路并发各拉 512 KiB 算聚合吞吐。
这一点是实测定下来的：AppHost 的 `network.fetch` 与下载器不是同一条网络路径，同一个
地址两边量出来能差几十倍（曾出现样本 0.84 MB/s、实际下载 43 MB/s），拿 AppHost 的数
当作带宽依据会把两条源的地位弄反。服务起不来时才退回 AppHost 自己测，那时只信排序
不信数值。

CDN 上没有这个版本时它会 404，样本拉不回来，自然被淘汰，所以不需要再单独探一次
“这个 tag 在不在”。样本只读 1 MiB 就抬断，不会把整份文件拉下来；结果按源组合缓存
十分钟，自动下载一批文件只竞速一次。实际走的源记在下载记录的 `source` 字段里。

CDN 下载失败（5xx、超时、连接被断这类网络问题）时会换下一条：各条是同一份产物，
校验还是同一把 sha256。sha256 对不上、磁盘写不进去这类失败不换源，换一条线路也是
同一个结果。卡住不动也算失败：二十秒内一个字节都没给就取消这次下载改走下一条，
不让每条各自超时把等待翻倍。失败信息里会写明是哪个源没成。
下载完按库里存的 GitHub 官方 sha256 校验；上游没给 sha256 的版本仍然允许下载，
但结果里 `verified: false`。

**没有** `app/ui.open-external`：宿主的界面能力白名单里，`external.open` 只允许 `page / widget / settings / function-panel`，不含 `card`，而这面卡在宿主里就是 `card` 槽位。所以卡底的数据来源只作纯文本展示，不做成可点链接。

## 未读提醒

库里比“已读锚点”新的版本数就是未读数。锚点是一个 tag（`state.last_seen_tag`），
用户停在最新一版时写入；入一版计数就加一，不需要另存一份清单。

那颗点画在两处：宿主卡片页按钮上（`ctx.surfaces.setCardChrome` 的 `activity`），
和页内“版本”标签上。**后端是唯一写入者**：页面写过的话两边就得互相读对方的
`revision`，谁落后谁被拒；真相本来就在库里，所以页面只发一句“我看过了”
（`POST /seen`），点灯灭灯都由后端算。

宿主那边的 chrome 描述是运行态：卡片页面没挂载时写不进去（`POST /activity` 的
`views` 读数能看出来）。所以人在别的应用里时，真正跨得过去的提醒是系统通知；
标签上的这颗点管的是“人就停在这张卡上，但没在看最新那一版”。

## 发到群

新版本入库后，按勾选的后缀把安装包传到指定 QQ 群：先是本 App 自己把文件下到本地
（镜像、续传、sha256 校验都在下载那条路上），再把**本机路径**交给 HanaMilky 上传。
不把 GitHub 直链交给它：它的下载器没有镜像、没有续传，而且入队前会把整份文件读进内存。

为什么分两步、为什么用 `hana_*` 动作：宿主给 App 调本机服务的单次请求上限是 30 秒
（`ctx.runtime.fetch` 的 timeout 上限），一个安装包传不完。所以上传拆成
「`hana_upload_group_file` 入队拿 job_id → `hana_get_upload_job` 每 2 秒问一次」，
同步的 `upload_group_file` 仍然在，但不适合大文件。

状态落在 `group_uploads` 表（`tag` + 文件名 一行）：`preparing` → `uploading` →
`done` / `failed`。同一份文件只传一次，库里已经 `done` 的会被跳过；页面上那颗丸子
变成失败态后可以手动重传（`force`），协议端会把同名文件标成 `existed`，不会重复占空间。

群里报一声用的是一条**合并转发**，节点里全是纯文本，作者是机器人自己：

1. `HanaAgent <版本>`、发布于、上一版、摘要、各类条数
2. 新功能 / 修复 / 改进 / 迁移，各一节（有才发），每条是标题 + 一句话 + 补充细节
3. 最后一节 `【Assets · N 个文件】`：**只列本次实际上传成功的文件**，每条给文件名、大小、sha256

内容全来自 digest 与附件表，不落任何模板配置。每个节点的 name 都写机器人自己的昵称，
不拿这个字段做表述——手机端拿 uin 解析真昵称，桌面端读 name，两边一致；本节是什么，
靠正文第一行的分节标签。

转发被拒或拿不到机器人自己的 uin 时，退成逐条普通消息，内容一样。

## 失败与重试

发群是自动任务，卡片上不放“现在传一份”的按钮；只有真出错时才给重试：

- 附件行上失败的那份显示“重传”，点一下就单独补这一份
- 资产区顶部出现一条提示（`N 份没传进群`）与一个“重试发群”，把这一版缺的一起补上
- 后端每 15 分钟把停在 `preparing` / `uploading` 且无更新的行扫成失败（进程重启、
  任务被队列淘汰都会造成这种僵尸行），否则它们会永远转圈，也没人去重试
- 开机时对一次账：僵尸行先问协议端那个 job，还认得且已 done 就直接记成 done 并带上
  file_id；问不到（协议端重启、队列淘汰）就看群文件里有没有同名文件，有就是 done；
  两样都没有才判“上传中断，可以重试”。传输在协议端跑，App 重载时它可能已经把文件
  传完了，只差没人记账
- 重试命中“群里已有这份文件”时把行回写成 done：否则一条传完了的假失败永远修不好，
  页面上的重试按钮也就一直亮着
- 每次定时检查时对最新一版补传一次，`attempts` 超过 2 次就不再自动重试，留给手动
- 同一版只发一次转发（`group_announced:<tag>`）：后面补传成功的不再重发一张卡

只在这一次真的有文件传上去时才发一串。

依赖另一侧：HanaMilky 要装着、QQ 要在线，本 App 要拿到 `app/services.call` 授权。
这三件缺任何一件，设置页都会直接指出来是哪一件。

## 设置在哪

`contributes.settings` 已撤除：设置不再是宿主设置窗里的一个标签页，而是主页卡顶部“版本 / 设置”切换出来的第二个视图。两个视图读写同一个后端（`GET /settings`、`PUT /settings`），配置的真相在 App 自己的库里。

## 已知边界

- 不比对版本号大小，只用 tag 去重。上游 tag 命名不保证单调，比对大小反而会误判
- `runtime.start` 必须带 `scope: "app"`：宿主的 App 侧 proxy 会给「非 app 作用域」的 start 自动塞一个 `callToken`（用来解析会话作用域），而 `local-machine` 明确拒收 `callToken`，于是从工具调用里发起的下载会直接报 “Local-machine execution does not accept readRoots, writeRoots, callToken, or taskId scope inputs.”。这一行不是可选项
- `v0.390.0` 在 tags 列表里不存在（`v0.391.2` 的 previousTag 指向它），接续逻辑按“找不到就继续往前”处理
- `v0.351.5` 往下整段无 digest，属于上游历史数据边界
- 未读点是宿主的运行态，只在卡片视图活着时能画；页面没挂载时 `POST /activity` 返回 `views: 0`，那一轮提醒只剩系统通知
- 壳到身体的一次调用有 30 秒上限（`ctx.runtime.fetch` 的 timeout 上限）。定时检查碰到极慢的网时页面会先收到超时错误，而这次检查仍在身体里跑完、通知照发
- 身体是 App 的子进程：App 重载与宿主重启会换一个进程，内存里的下载任务列表随之清空（文件层面的续传不受影响）。身体与父进程断开即自退，不会留下一个还在轮询的孤儿

## 许可

Mozilla Public License 2.0，见 `LICENSE`。
