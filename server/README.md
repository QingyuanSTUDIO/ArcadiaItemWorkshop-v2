# ArcadiaItemWorkshop v2 Server 2.24.0

阿卡狄亚物品创意工坊的 SQLite API 底座，面向 Debian 12 + 宝塔 Nginx 部署。

## 当前功能

- 旧版 `/api/items`：校验 `arcadia-item` v1 的八个分类和十个内容标签，支持上传、查询、分页与按来源去重举报，5 次有效举报后隐藏；
- 普通工坊支持按商品分类、物品类型、标签和品质组合筛选，支持作者编辑、赞踩举报、收录快照、积分及创作者称号；作品可由作者免费同步已收录的新版，管理员可下架或恢复作品。
- 常驻条目由管理员维护，登录玩家可一次读取完整目录。正文可原样保存 `{{user}}` 等酒馆宏，由 SillyTavern 在注入提示词时展开；服务端不执行宏，条目名称仍不允许宏。首次初始化提供与原终端一致的简介和栏位说明。
- 2.15 分类词库：固定 11 个商品大类与 4 个标签组，管理员只能在组内追加。公开读取全量词库，商品包格式仍为 `arcadia-item` v2；
- 终端 2.13 支持私人道具归档、兑换权找回、狄隆流水和任务奖励去重。世界书正文与关键词由终端生成。
- 主线道具由管理员发布到独立的 v2 商品目录，登录玩家可分批拉取，用于更新酒馆本地的系统默认世界书；物品说明正文支持酒馆宏并原样保存。
- `/admin` v2 管理网站，支持桌面侧栏与手机底部导航，所有静态资源均由本服务提供；
- 用户注册和登录；具备主账号与普通管理员权限层级。只有由 `ADMIN_USERNAME` 指定并在启动时绑定的主账号可任免管理员；普通管理员可管理普通账号和内容，但不能任免或封禁其他管理员。
- 旧「世界书本体」的接口和数据仍保留，网页已撤下该入口和转移目标。主线道具由终端生成世界书正文和触发策略。
- SQLite WAL 模式，适合单机轻量服务。

## 本机隔离测试（Node.js 22）

在仓库根目录用 PowerShell 执行以下命令。先准备好 Node.js 22 及与它匹配的 `better-sqlite3`。如已在 `server` 目录下安装独立的 Node 22，可将 `$node22` 替换为其可执行文件路径。测试无需常驻服务或 `.env`。

```powershell
Set-Location -LiteralPath '.\server'
$node22 = (Get-Command node -CommandType Application).Source
& $node22 --version
& $node22 --test
& $node22 --test .\test\resident-entries.test.js .\test\network.test.js .\test\workshop-vocabulary.test.js .\test\workshop.test.js .\test\account-data-http.test.js .\test\product-fields.test.js
```

`--test` 运行全套后端测试，使用回环监听、内存库和独立临时目录。最后一行只跑常驻条目、网络权限、词库、工坊筛选、账号兑换和商品字段回归。不要用 `npm start` 代替测试命令，它会使用服务配置中的数据库。

可另行执行 `& $node22 --test .\scripts\local-product-integration.mjs` 进行前后端联测。脚本从同级仓库 `XPL_Statusbar/src/network` 只读加载 `entries.mjs` 和 `drafts.js`，可用 `$env:XPL_NETWORK_DIR` 改目录。它会比对前端仓库根目录与后端 `src` 下的 `workshop-vocabulary.json`，然后验证草稿编译、默认和私人保存、交易所收录、删除原作后的授权恢复、世界书编解码和旧文案合并。联测只用回环临时端口、内存库和临时账号，不需要酒馆实例或远程服务。

## 本地启动

使用 Node.js 22，然后：

```bash
cd server
npm install
npm test
npm start
```

v2 默认监听 `127.0.0.1:9191`，独立数据库位于 `server/data/workshop-v2.sqlite`。在服务器本机访问 `http://127.0.0.1:9191/api/health`，确认 `ok` 为 `true` 且 `service` 为 `arcadia-item-workshop-v2`。不要复用旧项目的目录、环境变量或数据库。

### 后台持久运行（PM2）

在独立的 v2 仓库的 `server` 目录中，先按下方说明配置 `.env`。使用现有的 Node.js 22 和 PM2，以项目运行用户执行：

```bash
npm install --omit=dev
pm2 start ecosystem.config.cjs
curl -fsS http://127.0.0.1:9191/api/health
```

PM2 配置固定使用上述地址、端口和独立数据库；直接启动时可通过环境变量覆盖。若已用宝塔添加项目，不要再次在命令行启动。常用命令：

```bash
pm2 status
pm2 logs arcadia-item-workshop-v2
pm2 restart arcadia-item-workshop-v2
pm2 stop arcadia-item-workshop-v2
```

## 宝塔部署

1. 使用 Node.js 22 和 Nginx。确认本机 TCP 9191 未被占用，保留其他项目。
2. 从 GitHub 克隆 `QingyuanSTUDIO/ArcadiaItemWorkshop-v2` 的 `main` 分支到独立目录，例如 `/www/wwwroot/ArcadiaItemWorkshop-v2`。不要把仓库作为静态站点发布。
3. 在 `server` 目录复制 `.env.example` 为 `.env`。首次启动前设置独立的 `ADMIN_PASSWORD`、`SESSION_SECRET`，按下文选择酒馆来源策略。不要提交 `.env`。
4. 在 `server` 目录执行 `npm install --omit=dev`。用上面的 PM2 配置，或在宝塔 PM2 管理器单独添加 `arcadia-item-workshop-v2`，启动文件 `src/server.js`，运行目录为 `server`，确保该用户可以写入 `data`。
5. 在服务器本机验证健康接口。为 v2 设置独立的 HTTPS 域名，反向代理到 `http://127.0.0.1:9191`，不需要对公网开放 9191。客户端填写 HTTPS 地址。
6. 更新前先按下方说明备份现有 v2 数据库，再在 v2 仓库运行 `git pull --ff-only origin main`，按需更新依赖，仅重启 v2 进程并检查健康接口。

管理网站仅通过受信任的 HTTPS 入口访问。`/admin` 显示 7/30 天注册与留言趋势、最近注册和待审核统计。`/admin/users` 支持搜索和封禁，主账号拥有管理员任免权；普通管理员不能封禁其他管理员及其 IP。`/admin/content` 默认打开主线道具，可切换到常驻条目、创意工坊、审核队列和已下架分区。创意工坊、审核队列使用结构化商品详情和分栏编辑器，原始 JSON 默认折叠。旧的 `?module=worldbook` 书签也打开主线道具。`/admin/chat` 管理留言与禁言。管理网站使用同源 HttpOnly Cookie，不依赖酒馆前端。

总览中的内容条目数等于主线、常驻、已发布工坊三项之和，待审核单独显示。`/api/admin/overview` 保留 `entries.total` 和 `entries.worldbook` 的旧语义，并提供 `entries.defaults`、`entries.resident` 和 `entries.workshop`。

首次启动时，如果数据库还没有用户，会使用 `ADMIN_USERNAME` 和 `ADMIN_PASSWORD` 自动创建管理员账号。后续普通用户可通过 `POST /api/auth/register` 注册。世界书模块接口为 `/api/worldbook`，创意工坊模块接口为 `/api/worldbook/workshop`，均需登录。

### 反代与来源配置

`ALLOWED_ORIGINS=` 留空允许不同来源的酒馆使用 `Authorization: Bearer …`，跨域请求不要设置 `credentials: 'include'`。要限制来源，填写逗号分隔的完整来源（协议、主机和非默认端口，不含路径或末尾斜杠），如 `http://127.0.0.1:8000,https://tavern.example`。同源后台无需列入名单。跨域请求即使在名单内，也不能使用或改写后台 Cookie。来源限制不能代替登录和权限校验。

保留 `HOST=127.0.0.1`，仅允许本机可信进程直连。宝塔 HTTPS 站点的反向代理 `location /` 中使用以下配置；替换同名指令，不要重复添加或另外放开 CORS：

```nginx
proxy_pass http://127.0.0.1:9191;
proxy_set_header Host $http_host;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $remote_addr;
```

确认 Nginx 直接接收客户端请求，保留外部 Host（含非默认端口）并覆写上述头后，才将 `TRUST_PROXY=true` 并重启 v2 进程；无反代时保持 `false`。服务只信任回环连接，优先取单个有效的 `X-Real-IP`，否则只取 `X-Forwarded-For` 最右端。若只用后者，必须用 `proxy_set_header X-Real-IP "";` 清除来访者传入的同名头。前置 CDN 或多级代理需先在 Nginx 按可信上游还原真实地址，否则会把上游地址当成用户 IP。回环地址不参与 IP 封禁，也不覆盖已有真实 IP。

进程环境变量优先于 `.env`。PM2 已保留旧来源配置时，仅修改文件不足以更新进程。确认代理按上面配置后，可用 `HOST=127.0.0.1 ALLOWED_ORIGINS= TRUST_PROXY=true pm2 restart <v2进程名> --update-env` 更新已有进程，进程名以 `pm2 status` 为准。同步更新宝塔的启动配置，避免下次启动恢复旧值。

**排查「IP 待更新」** 时查看 `GET /api/admin/users` 的 `ipStatus`。它描述本次管理员请求的来源，不能推断每个玩家的历史连接。

| `ipStatus` | 含义 |
| --- | --- |
| `proxy-off` | 本机连接未启用反代信任，本机隔离测试中属正常现象 |
| `missing-header` | 已信任同机反代，但没有可用的非回环地址 |
| `forwarded` | 取得有效转发地址，支持 `IPv4:端口` 和 `[IPv6]:端口` |
| `direct` / `unknown` | 非回环直连 / 无法识别连接地址 |

管理列表将空值、无效地址、历史回环地址统一返回为 `last_ip: ""`，界面显示「暂无记录」。查询列表不会批量改写历史记录。玩家下次登录或发起已认证的归档等请求时，有效地址才会更新记录。缺少有效地址时保留上次有效 IP。

### 玩家账号 HTTPS 直连（可选）

保留 `HOST=127.0.0.1` 和管理站点反代。默认不启用公网监听。如需让酒馆账号不经反代直连，在 **v2 的服务器本地** 配置全部三个环境变量；未启用时三个都留空。

- `DIRECT_HOST`：服务所在网卡可绑定的独立 IPv4 地址，不能是通配地址或管理监听地址。若公网 IP 由 NAT 映射，此处填写实际网卡地址。
- `DIRECT_TLS_CERT`：PEM 证书链的绝对路径。证书必须受玩家浏览器信任，且 SAN 包含客户端实际访问的公网 IP，不是仅签给域名的证书。
- `DIRECT_TLS_KEY`：对应私钥的绝对路径，仅授权服务运行用户读取。证书和私钥放在仓库外，续期后重启 v2 加载新证书。

该监听与本机 HTTP 入口共用 `PORT`（默认 9191），只允许 `/api/health`、`/api/archive`、`/api/quests/claim` 和 `/api/auth/` 下的 `register`、`login`、`me`、`title`、`points`、`redeem`、`refund`、`logout`，仅使用 Bearer，不接受代理头或后台 Cookie。工坊和主线道具均通过正常 HTTPS 反代入口访问。先确认本机监听正确，再单独放行该接口的 TCP 端口，从外部使用 `curl -fsS https://<公网IPv4>:9191/api/health` 验证证书和服务名称。不要开放管理用的 HTTP 监听，勿关闭证书校验。直连时客户端网络工具可看到目标 IP。

### 升级与备份

**新版首次启动前备份实际 `DATABASE_PATH` 指向的整库**（默认 `server/data/workshop-v2.sqlite`）。建议先停止所有写入该库的进程，再将主文件和仍存在的同名 `-wal`、`-shm` 文件一起复制到独立备份目录，确认副本可恢复。不要在服务写入时单独复制主文件，也不要把不同时间的主文件和 WAL 混用。回滚数据库前先停服，恢复同一批备份并使用匹配的服务版本。

沿用已有 v2 库；启动时自动迁移工坊索引、互动、称号、积分和收录数据，并在独立事务中创建 `default_items`（商品）、`default_item_catalog`（目录版本）、`user_archive`（账号归档）、`point_ledger`（积分流水）和 `quest_claims`（任务领取记录）。无需手工删表、重建库或从普通工坊导入。新目录初始为空，重复启动不会清空目录或重置版本。玩家更新前也应备份本地世界书。

2.16 部署时须包含 `src/workshop-vocabulary.json`。升级后首次启动会为现有工坊条目在 `workshop_facets` 中补齐 `itemType` 索引，也兼容缺少商品分类索引的早期库。回填与 `workshop_facet_migrations` 记录在同一事务中提交。重启跳过已完成的回填，包括没有类型的旧文本。后续写入和转区由触发器维护索引，原包和快照保留原样。`workshop_vocabulary_additions` 保存本库的追加内容和修订号，随 SQLite 一起备份、恢复。不同数据库不共用扩展词。

常驻条目使用独立的 `resident_entries` 和 `resident_entry_catalog` 表。建目录和写入两条初始记录在同一事务中完成，重启保留编辑结果和版本，不从世界书或商品表导入。

新增的 `point_redemption_sources` 表仅为指定来源的兑换记录保存来源标识。已有 `point_redemptions` 记录无需回填，仍可按原操作号重试和退款。

## API

### 健康检查与旧版条目

- `GET /api/health` 返回 `ok`、`service` 和 `package.json` 中的 `version`，管理后台显示同一个版本。
- `GET /api/items?q=关键词&category=武器&limit=30&offset=0`
- `GET /api/items/:id`
- `POST /api/items`
- `POST /api/items/:id/report`，请求体：`{"reason":"举报理由"}`

### 商品分类与词库

`GET /api/workshop/vocabulary` 通过常规 API 入口公开读取，不需要登录。HTTP 200 直接返回 `{revision, types, tagGroups, itemTypeFilter: true}`。客户端读取顶层 `itemTypeFilter`，仅在值为 `true` 时启用类型筛选。旧服缺少该字段时可继续使用原有筛选。`revision` 从整数 1 开始，独立于商品修订号和主线道具目录版本。`types`、`tagGroups` 是按组名索引的字符串数组，先列出 `src/workshop-vocabulary.json` 的内置值，再按追加顺序列出扩展值。

- `types` 的键固定为道具、装备、饰品、武器、消耗品、材料、纪念品、改造、纹身、生物、特殊。完整商品的 `meta.category` 必须是其中一项，`item.item_type` 必须精确匹配该组内的值。例如「饰品 / 吊坠」有效，「道具 / 吊坠」和「道具 / 道具」无效，不自动去空格、推断或转换旧分类。
- `tagGroups` 的键固定为物品、用途、特性、题材。`meta.tags` 必须是数组，可空，最多 20 个不重复的词库标签，允许跨组选择。物品组含「情趣用品」。

**仅管理员追加**：`POST /api/admin/workshop/vocabulary` 沿用管理员登录及封禁检查，每次只收以下四个字段。例如从初始词库追加一个物品类型：

```json
{"kind":"type","group":"道具","value":"星盘","expectedRevision":1}
```

成功返回 HTTP 200 和与 GET 同形的**全量词库**，此时 `revision` 为 2。再追加一个标签可发 `{"kind":"tag","group":"用途","value":"观星","expectedRevision":2}`。只允许 `type` 对应已有大类、`tag` 对应已有标签组。不能新建组、改名、删除或重排。

- `value` 限 1 至 12 个汉字（Unicode `Unified_Ideograph`），不接受空白、数字、标点或多个名称。类型在所有大类内唯一，标签在所有标签组内唯一，均包括内置项。每个大类最多追加 20 个类型，每个标签组最多追加 20 个标签，不计内置项。
- 保留名称：金钱、货币、全部、不限、无、其他、未分类、无具体部位，以及本类词库的组名。物品类型还不能使用旧世界书分类名。
- `expectedRevision` 必须是最近读取的正安全整数。服务器在同一 SQLite 写事务中复核管理员身份、修订号、重名与配额，成功才加一。参数错误、重复、保留名或超额返回 400；旧修订号返回 409，应重新 GET 并核对后再提交。并发提交同一版本最多成功一次。

管理员也可在 `/admin/content?module=vocabulary` 的「分类词库」页面追加。主线道具、普通私人备份、作者发布或更新、管理员编辑工坊、转入工坊和审核重新上架都使用当前词库。`kind:"draft"` 仍允许不完整的分类、类型和标签文本。历史纯文本及旧包读取保持原样；只含索引和价格的精简 v2 写入仍校验标签和品质。只要有 `item.item_type`，即使值为空、缺少 `meta.id` 或没有 `lore`，也按完整商品校验。结构化世界书正文仅用于本地，不能代替商品包发布。

### v2 商品包文案与恢复

主线道具的 `item`、私人归档的 `data` 和交易所 `content` 中的完整 `arcadia-item` v2 商品包共用以下规则。`lore` 和 `display` 是对象。除 `lore.keywords` 外，表中的文案可省略或使用空字符串。字段按 Unicode 码点计数，换行也计入长度。

| 字段 | 上限 | 格式 |
| --- | ---: | --- |
| `lore.keywords` | 12 项，每项 40 字 | 必填数组，可为 `[]`。每项为非空单行文本，去掉首尾空白后不得以 `/` 开头 |
| `lore.mechanism_usage` | 1850 | 多行使用方法与机制 |
| `lore.scenarios` | 800 | 多行使用场景 |
| `lore.safety_override` | 800 | 多行安全覆盖 |
| `lore.ai_directive` | 1000 | 多行 AI 须知 |
| `lore.background` | 800 | 兼容旧版，可多行 |
| `lore.usage`、`lore.mechanism`、`lore.limitations` | 各 500 | 兼容旧版，可多行 |
| `display.summary`、`display.cover`、`display.author_note` | 分别 200、400、320 | 单行纯文本 |

商品包内的世界书正文文案（物品描述、效果、来历、AI 须知及发布简介等）允许 SillyTavern 宏并原样保存，由酒馆注入提示词时展开；服务端不执行宏。名称、ID、触发关键词、标签、分类、物品类型、品质、部位等标识或枚举字段仍拒绝宏。所有文案仍拒绝超长文本、其他控制字符和 HTML。多行文案允许 LF、CR 和制表符。完整包长度上限为 20000 个 UTF-16 代码单元，交易所按原始 JSON 字符串计算。HTTP 请求体上限为 128 KiB。

新旧字段可以共存，服务端不合并、不截断、不回写历史包。编辑器优先使用非空的 `mechanism_usage` 和 `safety_override`，缺失时分别从 `background`、`usage`、`mechanism` 拼接和从 `limitations` 回填。三个旧字段填满后加上中文标签和分段共 1817 字，仍可重新保存。

已上架旧商品首次收录可保留旧分类、自由填写的非空类型和旧标签，不要求作者仅为词库升级而重发。对完整商品仍检查物品资料、文案安全和价格：收录价与单次兑换价均须为 0 至 999999999 的整数，缺少兑换价的旧商品需要作者补价。字段错误返回 400，不扣分、不生成授权。恢复私人道具或草稿时读取 `item.data`，恢复兑换权时解析 `kind=license` 的原始 `item.content`，无需重新收录，也不依赖当前在售版本。

### 普通工坊与账号

以下接口沿用现有账号登录和封禁检查。酒馆使用 `POST /api/auth/login` 返回的 `token`，请求头为 `Authorization: Bearer <token>`。普通工坊根路径为 `/api/worldbook/workshop`，与旧世界书 `/api/worldbook` 分开。

完整的 v2 商品在工坊内检查重名。旧世界书和主线道具中的同名记录不阻止上传，工坊内同名或同 UID 的作品仍受保护。原始文本沿用旧版重名规则。后台按审核状态显示「已发布」或「待审核」，`enabled` 只控制世界书的默认开关。管理员修改工坊条目时携带 `ifUpdatedAt` 防止覆盖其他人的新版本。

**两种分类筛选**：词库同步成功后可用 `GET /api/worldbook/workshop?productCategory=饰品&limit=10&offset=0`。`productCategory` 只接受上述 11 个大类，空值不筛选，未知值返回 400。优先按 v2 包内 `meta.category` 归类；无包、无可识别分类时退回外层 `category`。旧名称映射为「药品 → 消耗品」「特殊改造 → 改造」「商品、综合商品 → 道具」，其他同名分类直接匹配。分类索引在写入或更新时维护，列表先在 SQLite 筛选，再计数、排序和分页。

未同步时可继续使用原 `category` 参数，只匹配外层八类：商品、综合商品、生物、药品、改造、特殊改造、装备、武器。两个参数同时传入时取交集。例如外层 `category=装备` 可包含包内 `productCategory=饰品` 的商品。返回条目的外层 `category` 及世界书写入协议不变。

**物品类型筛选**适用于 `GET /api/workshop` 和 `GET /api/worldbook/workshop`。两个列表入口使用相同的登录校验、筛选和分页规则。可用 `GET /api/workshop?itemType=工具&productCategory=道具&tag=魔法&quality=普通&limit=10&offset=0` 浏览，追加 `&mine=1` 查看自己上传的已发布和待审作品。

`itemType` 取当前服务端 `types` 任一组中的单个值，支持管理员刚追加的类型。省略或空值不筛选，未知类型和多余空格返回 400。按 v2 包内 `item.item_type` 原值精确匹配，`工具` 不会命中 `交通工具`、同名标题或无类型旧条目。SQLite 先取类型、分类、标签、品质等条件的交集，再计数、排序、分页。合法条件没有交集时返回 `total: 0` 和空数组。

- **浏览**：`GET /api/worldbook/workshop?tag=魔法&tag=记忆&match=all&quality=稀有&limit=20&offset=0`。`tag` 可重复，默认要求全部命中，`match=any` 表示任一命中。支持 `q`（名称、作者、标签）、`worldbook`、`category`、`author`、`authorId`、`mine=1`（自己发布及待审的作品）。先筛选计数再分页，`limit` 可取 10、20、50，默认 10；`sort` 可取 `newest`、`oldest`、`downloads_desc`、`downloads_asc`、`likes_desc`、`likes_asc`。响应含 `items`、`total`、`limit`、`offset`、`creator`，条目含 `myVote`、`owned`、`authorTitle`。
- **发布和修改**：向根路径 POST 条目，`content` 是字符串，v2 商品使用 JSON 字符串，`meta.tags` 最多 20 个不重复的固定标签，`item.quality` 须为八档品质之一；保留历史文本兼容。新建建议传 `createOnly: true`，修改须为原作者，带回 `id`、`uid`、`worldbookName` 及 `ifUpdatedAt: 原 updatedAt`，冲突返回 409。仅原作者可 `DELETE /api/worldbook/workshop/:id`。
- **互动**：`POST /api/worldbook/workshop/:id/like`、`/dislike` 同选取消、异选切换；`/report` 每账号一次，累计 10 次转入待审。`/download` 统计下载，独立收录人数按用户去重。
- **收录**：`POST /api/worldbook/workshop/:id/collect` 提交 `{free, expectedPrice, ifUpdatedAt}`，`free` 为布尔值。首次收录检查上架状态、版本和 `meta.point_price`，付费收录与扣分、保存快照、计数在同一事务内完成；余额不足返回 402，版本或价格变化返回 409。重复收录返回原快照和 `alreadyOwned: true`，不重复扣分，即使原作修改或删除也不覆盖快照。
- `GET /api/auth/me` 返回当前账号的 `points` 和 `creator`。`POST /api/auth/points` 设置本人积分（0 至 999999999）。作品数、点赞、下载和去重收录人数按已发布作品统计。

### 成就与定制称号

- `creator.titles` 列出可见称号和解锁进度，`creator.titleDetails` 描述正在佩戴的称号。`POST /api/auth/title` 优先使用 `{titleId}` 佩戴已解锁称号，兼容旧客户端的 `{title}`。
- 频道发言与首次确认的系统任务计入成就。系统判定后玩家点领取或核实不改变完成来源。玩家主动手动完成和没有完成方式的旧记录不计入。升级自动核对历史 `system` 记录，只补缺，不把旧 `manual` 猜成系统完成，也不减少既有进度。
- 本人登录、刷新、领奖等响应中的 `creator.questStats` 返回跨聊天累计的 `total`、八档 `byRank`（E/D/C/B/A/S/SS/SSS）和 `unranked`。与称号共用服务端 `title_progress`，不受称号目标或本地删行影响。未评级系统任务只计总数和未评级。
- 后台「用户管理」可查看用户持有和佩戴的称号。「称号管理」(`/admin/titles`) 仅对配置的主管理员开放，每个账号最多一个定制称号，可修改或撤回。公开留言保留发送时的身份快照，已佩戴的定制称号改名或撤回后同步更新；匿名留言不公开账号或称号。

### 作者收益、兑换与退款

从 2.22 起，首次付费收录时，服务端将买家实付减去平台抽成后的狄隆计入作者余额，同时保存兑换权、计数和双方流水。免费收录、零元、自购或作者账号不存在时不产生收益或抽成，既有收录不补发。作者余额无法容纳本次净收益时返回 409（`code: "payout_unavailable"`），不扣买家、不写兑换权。

**平台抽成**：在后台「工坊收益」设置付费收录、首次兑换实物、再次兑换实物三项比例（默认均为 0%，可填 0 至 100 的整数）。买家仍按标价支付，抽成按 `floor(实付 × 比例 / 100)` 计算，余下计入作者狄隆余额；实际抽成单独记入平台流水，不进入管理员账号。后台提供累计抽成和最近 20 笔记录。管理员接口 `GET /api/admin/workshop/commission` 查询，`POST` 保存 `{collectionPercent, firstRedemptionPercent, repeatRedemptionPercent}`。

`POST /api/auth/redeem` 必填 32 位十六进制 `operationId` 和非负整数 `price`，可附带 `label`。**兑换请求禁止携带 `free`**，即使值为 `false` 或 `null` 也返回 400。工坊 `/collect` 仍可使用 `free` 免费收录兑换权，后续兑换按单次兑换价结算。实际标价为零时正常提交 `price: 0`。

| 来源 | 请求中附加的字段 | 新操作如何校价 |
| --- | --- | --- |
| 主线道具 | `defaultItemId` 传商品包的 `meta.id` | 取 `default_items` 当前版本的 `meta.redeem_price` |
| 已收录兑换权 | `offerId` 传收录记录的 `item.id`（工坊条目 ID） | 取当前账号 `workshop_collections` 中该条快照的 `meta.redeem_price`。原作改价或下架不影响快照 |
| 旧客户端或无服务端来源的道具 | 省略两个字段 | 沿用原来的 `price` 扣款，服务端没有来源可供比价 |

两个来源字段最多传一个，标识限 1 至 96 位英文字母、数字、点、下划线或短横线。两个都传或标识格式错误返回 400。下例兑换主线道具，单次扣除 12 狄隆。

```json
{"operationId":"1234567890abcdef1234567890abcdef","price":12,"defaultItemId":"main.echo","label":"回音石"}
```

首次请求在同一 SQLite 写事务内校价、扣款并写入操作号、来源和流水。找不到指定记录、未收录、缺少有效兑换价或价格不符均返回 409，余额不足返回 402，失败不扣款也不占用操作号。成功返回 `{points}`。同一账号用相同操作号、来源和价格重试时直接返回当前余额，不再核对新价格，也不重复扣款或记账。已成功的操作号改传价格或来源返回 409。退款用 `POST /api/auth/refund` 提交 `{operationId}`，按原扣款金额退款，重复请求只退款一次。

- **交付确认**：兑换请求可传布尔值 `confirmDelivery: true`。只有绑定 `offerId` 且实际扣款为正、作者存在且不是买家时，才暂记作者收益，返回 `{points,deliveryPending:true}`。待确认期间重试同一兑换也返回该标记；是否进入待确认以首次扣款为准。旧客户端、省略该参数或不符合上述条件时保持原有响应和退款语义。新收录保留作品原作者账号，即使原作下架或删除；旧收录仅在能通过服务端原作 ID 找到作者时计算收益。
- **确认到账**：交付完成后调用 `POST /api/auth/redeem/confirm`，提交 `{operationId}`。成功或已确认返回 `{points}`；不存在或非本人兑换返回 404；已退款返回 409（`code: "redemption_refunded"`）；作者暂时无法入账返回 409（`code: "payout_unavailable"`），可重试。没有待付收益的有效操作确认时只返回余额，仍可按原流程退款。确认前退款会取消待付收益；确认后退款返回 409，不回退任何一方余额。
- **再次兑换抽成**：同一买家对同一工坊作品已有确认结算的实物兑换时，新操作使用「再次兑换」比例。待确认、交付失败已撤销、旧版未上报交付的记录不算。比例在扣款时确定，确认时才与作者净收益一并入账；设置改动不影响历史流水或待确认订单。主线和私人道具不抽成。不提供玩家退款，`/api/auth/refund` 只沿用终端原有的交付失败回滚用途。

### 玩家归档、授权快照、积分流水与任务奖励

这些接口与账号 API 使用相同的登录、封禁校验和账号隔离；也可通过玩家 HTTPS 直连入口使用 Bearer。分页统一返回 `{items, total, offset, limit}`；`offset` 默认 0、范围 0 至 1000000000，`limit` 默认 50、范围 1 至 100。

- **读取归档**：`GET /api/archive?kind=private|draft|favorite|license|ledger&offset=0&limit=50`，`kind` 每次只能选一个。
- **私人道具**：`POST /api/archive` 接受 `{kind:"private", id, expectedRevision, data}`。`data` 必须是标准 `arcadia-item` v2 包，`meta.id` 必须等于 `id`、`meta.point_price` 必须为数字 `0`，其余内容沿用主线道具验证；作者由服务端写为当前账号，不做重名检查。响应 `{item:{id,revision,data,updatedAt}}`。
- **旧私人快照**：备份旧类型或旧标签时可在请求顶层附加 `legacySnapshot:true`，保留历史分类、类型和标签，不放宽商品结构、文案及其他字段校验。仅适用于写入本人的 `private` 归档，不能用于删除、上架或发布主线道具。公开发布前仍须改为当前词库选项。
- **未发布草稿**用 `kind:"draft"`，`data` 结构为 `{values, section}`，`section` 为 `basic`、`lore` 或 `offer`。`values` 是扁平对象，值均为字符串，允许空值和未完成文案。支持上表中去掉 `lore.` 和 `display.` 前缀的全部字段，以及 `item_name`、`item_type`、`quantity`、`unit`、`quality`、`slot`、`form`、`wear_state`、`durability`、`item_attr`、`effect`、`origin`、`price`、`category`、`world`、`tags`、`point_price`、`redeem_price`、`instruction`。草稿的 `keywords` 是最多 1200 字的编辑器原文，编译后才变为数组。`effect`、`tags`、`keywords`、`instruction` 可以换行。展示字段仍为单行。拒绝未知字段，不保存账号、owner、引用或密钥字段。单条序列化数据最多 64 KiB。
- **收藏**：`kind:"favorite"` 使用 `id` 作为已发布 offer ID，`data` 形状为 `{name,author}`。服务端从真实已发布作品取得并存储名称、作者，不信任客户端值。收藏 GET 条目另含 `offer`：返回最新可见作品（与当前工坊列表单条结构相同），作品已下架、删除或待审时为 `null`。
- **授权/收录快照**：`kind:"license"` 只读，返回 `{id,name,content,authorName}`；数据来自原有 `workshop_collections`，原作品下架或删除后仍保留，不重复收费或增加统计。兑换权的版本核对与更新走下述独立接口，不修改此档案接口。
- **积分流水**：`kind:"ledger"` 只读，单条为 `{id,kind,amount,balance,label,createdAt}`，按最新优先。`kind` 为 `set`、`collect`、`redeem`、`refund`、`quest`、`workshop_sale`；`amount` 是带符号的实际狄隆变动，免费收录记录为 0。作者收益记为正数，手动设置本人狄隆只追加 `set`，不修改既有流水。流水和对应余额在同一 SQLite 事务写入；可选兑换标签通过 `/api/auth/redeem` 的 `label` 传入，退款沿用原兑换标签。
- **修订与删除**。向 `POST /api/archive` 新建时传 `expectedRevision:0`，更新时传当前归档修订号。成功后修订号加一。删除时传 `{kind,id,expectedRevision,remove:true}`。更新和删除可额外传 `ifUpdatedAt`，值为上次读取的 `updatedAt` 原文。建议两者一起提交，以识别另一台设备删除后用同一 ID 重建且修订号相同的记录。任一条件不匹配时返回 409，请刷新后核对。删除后用 `expectedRevision:0` 重建，不带 `ifUpdatedAt`。归档 ID 允许 1–96 位 ASCII 字母、数字、点、下划线或短横线。`license` 和 `ledger` 只读。
- **任务领取**：`POST /api/quests/claim` 接受 `{questId,reward,title}`；`questId` 为 32 位小写十六进制，`reward` 为 1–99999 整数，`title` 最多 80 字。可选 `rank` 为 E 至 SSS，`completion` 为 `system` 或 `manual`，由前端报告。返回 `{points,alreadyClaimed,creator}`；报告完成方式时另返回首次记录的 `quest:{completion,rank,reward}`。同账号同 `questId` 只累计、发奖一次，重试不能改来源、等级或金额。余额将超过 999999999 时仍返回 409 且不改变余额，系统任务会先记完成和称号，返回 `rewardPending:true`、`quest` 和 `creator`；调低余额后用原 ID 重试只补发狄隆。启动时自动增加 `quest_claims.reward_pending`，旧记录默认已发放。

### 已收录兑换权版本核对与更新

玩家只更新账号已经收录、且当前存在于本机「阿卡狄亚网络·兑换权」世界书中的条目。此功能更新的是兑换权内容快照，不会向背包添加物品，不会重复收录、扣除狄隆或增加下载量。前端可逐件更新，也可批量核对整本兑换权世界书；批量操作不受当前搜索、分类、标签、品质筛选和列表分页影响。下架作品仍可从账号取回本人原先保存的版本，但不会取得不可见的作者新稿。

- `POST /api/license-updates/check` 接受 `{ids:["offer-id", ...]}`，一次 1 至 50 个唯一工坊条目 ID。结果按请求顺序返回；状态为 `current`（与作者当前公开版一致）、`update`（作者有新版）、`unavailable`（作品已下架或删除）、`unowned`（账号未收录）或 `invalid`（商品包不符合更新要求）。响应的快照指纹用于之后确认时防止作者或玩家设备并发修改。
- `POST /api/license-updates/update` 接受 `{id,expectedSnapshot,expectedLatest}`。服务端在 SQLite 写事务内重新核验账号的收录快照、作者当前公开版本和商品修订，再原位更新玩家账号快照。确认过期返回 409；失去收录返回 404；不可用或商品无效不写入。相同确认的安全重试不会重复写账。
- `POST /api/license-updates/restore` 接受 `{id,expectedSnapshot}`，在玩家本人快照仍匹配时返回该账号已保存的内容，可用于下架后找回或本机世界书写入失败后的恢复。此接口不改写账号快照。
- 更新路由需要有效登录且遵循封禁检查。请求字段不允许携带其他用户、价格或扣款数据。`kind:"license"` 的 GET 归档保持只读，`expectedSnapshot` 与 `expectedLatest` 必须是完整的小写 SHA-256 指纹。

### 常驻条目

通过常规 API 入口使用 Bearer 令牌或同源后台 Cookie。跨域请求须使用 Bearer。服务端校验当前账号和 IP 封禁状态。

- `GET /api/resident-entries` 供已登录玩家和管理员读取，返回 `{version, items: [{id, name, content, enabled, order, revision}]}`。一次返回全部条目，包含默认关闭项，按 `order` 降序、同序按 `id` 升序排列。
- `POST /api/resident-entries` 仅管理员可用。新建时省略 `id`，传 `expectedRevision: 0`。服务端生成 UUID，新条目 `revision` 从 1 开始。编辑时传原 `id` 和该条目上次读取的正整数 `revision` 作为 `expectedRevision`，并完整提交四个可编辑字段。
- 成功返回 HTTP 200 和 `{version, item}`。`version` 代表整个常驻目录，成功写入一次加一。编辑时仅被修改条目的 `revision` 加一。没有删除接口。

初始目录 `version` 为 1，两条初始记录的 `revision` 均为 1。`intro` 为「阿卡狄亚终端 · 简介」，顺序 110、默认开启。`slots` 为「装备分类 · 栏位占位」，顺序 109、默认关闭。酒馆端固定蓝灯常驻、插在角色定义后。`enabled` 仅决定新装默认开关，已有本地开关由玩家保留。

新建请求示例

```json
{"name":"旅人手记","content":"第一行\n第二行","enabled":false,"order":108,"expectedRevision":0}
```

| 字段 | 规则 |
| --- | --- |
| `name` | 单行纯文本，去首尾空白后 1 至 80 个 Unicode 码点，全目录唯一 |
| `content` | 非空纯文本，最多 6000 个 Unicode 码点，保留原有空格和 CR、LF 换行，不能全为空白 |
| `enabled` | 布尔值 |
| `order` | 0 至 9999 的整数 |

名称拒绝尖括号、脚本、控制字符和宏分隔符 `{{` 或 `}}`（单侧也拒绝）。正文允许原样保存 SillyTavern 宏，由酒馆注入提示词时展开；仍拒绝尖括号、脚本及换行以外的控制字符。未知字段包括 `strategy`、`position`、`revision` 均会被拒绝。

格式错误返回 400，未登录返回 401，账号或 IP 被封禁、普通玩家写入返回 403。重名、目标不存在、修订号冲突、超过 64 条上限时返回 409。上限包含两条初始记录，已满仍能编辑。失败不增加任何版本，遇到修订号冲突应重新读取后核对。

### 主线道具目录

主线道具沿用 `/api/default-items` 路径和 `arcadia-item` v2 包格式。`meta.point_price` 固定为 0，单次兑换按 `meta.redeem_price` 校价。

网页端从「内容管理 → 主线道具」点「新建主线道具」，或选中已有道具点「编辑道具」。物品资料使用当前分类词库，效果和触发词每行一条。「AI 须知」管理用法、使用场景、安全覆盖和 AI 指令。「发布信息」设置单次兑换价、来源世界、简介和标签。预览只在本页进行，点「确认发布」才提交。作者由服务器按当前管理员账号填写。

网页和酒馆管理员面板共用商品 ID 和修订号。遇到修订冲突可点「核对新版」，逐项选取新版或草稿内容，再合并、预览和确认发布。发布后在酒馆兑换中心更新已收录的主线道具。常驻条目单独管理，旧世界书内容不会自动转成主线道具。

后台以 `GET /api/default-items?locate=商品ID` 在一次读取中定位对应页。`locate` 优先于 `offset`，缺少该 ID 时按其排序插入位置取页，使用方须核对返回的 ID。小目录在网页内合并检索，超过 500 件后按页浏览和筛选。

**读取**：`GET /api/default-items?limit=50&offset=0` 需要登录。返回 `{items, total, limit, offset, version}`，`items` 中每个元素直接是 `arcadia-item` v2 商品包，不是条目包装或 JSON 字符串。服务端固定每页最多 50 个，按 `meta.id` 升序排列，改名不影响顺序。`offset` 从 0 开始，越界返回空数组。`version` 是整个目录的非负整数，与单件的 `meta.revision`、格式版本 `version: 2` 不同。

酒馆同步时按 `offset=0,50,100,...` 取齐 `total` 个包。每页的数据、总数和版本来自同一读事务；跨页发现版本变化应丢弃本轮结果，从第一页重新获取。拉取失败或校验不通过时保留本地原书。客户端依据商品包生成系统默认世界书条目，不应覆盖私人收录或已购兑换权。

**发布**：`POST /api/default-items`，仅当前数据库角色为 `admin` 的账号可发布。酒馆可以用同一个后台管理员账号正常登录，跨域使用 Bearer，同源也可复用后台 Cookie。请求只接受 `item` 和 `expectedRevision`，例如：

```json
{
  "expectedRevision": 0,
  "item": {
    "format": "arcadia-item",
    "version": 2,
    "meta": {
      "id": "base.echo-stone", "revision": 1, "world": "浮岛", "category": "道具",
      "tags": ["魔法", "记忆"], "point_price": 0, "redeem_price": 12
    },
    "item": { "item_name": "回音石", "item_type": "工具", "quantity": 1, "unit": "枚", "quality": "非凡", "effect": ["回放声音"] },
    "lore": {
      "keywords": ["回音", "留声石"],
      "mechanism_usage": "握在手心录音。\n轻敲两次回放。",
      "scenarios": "旅行途中记录鸟鸣。\n归家后播放。",
      "safety_override": "仅回放已录制的声音。",
      "ai_directive": "描述回放时注明声音的来源。"
    },
    "display": { "summary": "记录沿途的声音" }
  }
}
```

- 新建用 `expectedRevision: 0`、`meta.revision: 1`。更新保留 `meta.id`，传入当前修订号 `n` 和新修订号 `n+1`。可改名；去掉首尾空白后的名称在主线道具目录内唯一。发布不会写入普通工坊、主世界书或收录表。
- `meta.id` 为 1 至 96 个英文字母、数字、下划线、点或短横线。`meta.point_price` 必须为数字 0，`redeem_price` 必填且为 0 至 999999999 的整数。分类、类型和标签使用当前词库，品质使用固定八档，数量为 1 至 9999 的整数；装备、饰品或指定部位的商品必须有非空部位且数量为 1。
- 文案遵循上方 v2 商品包规则。`meta` 和 `item` 中的文本保持单行。`item.effect` 最多 12 项，每项最多 220 字且不含分号，名称不可用 `/` 开头。拒绝自定义字段、原始 `content`、`strategy`、`position` 等。
- 成功返回 HTTP 200 和 `{item, version}`，`item.meta.author` 由服务器写为本次发布者的当前用户名。商品写入和目录版本加一在同一事务中完成。结构错误返回 400，未登录 401，禁止访问或非管理员写入 403，过期、跳号、重复创建或同名冲突 409；失败不增加版本。

## 聊天与管理

### 系统公告

打开管理网站的「聊天管理 → 系统公告与清理」（`/admin/chat`）。账号需要管理员权限。

1. 填写标题（最多 80 字）、可选版本号（最多 32 字）和正文（最多 1200 字）。正文保留换行，按纯文本显示。右侧或下方可以查看公开消息的保留设置。
2. 「保存草稿」只写后台。确认实时预览后，点「发布公告」或「更新公告」。同一时间显示一条公告。发布会一并保存草稿，之后可以继续改稿。
3. 「撤下公告」经确认后停止展示，保留已保存的文案。酒馆 2.14 在聊天页的下一次请求中接收变化，即使没有新消息也会更新。未发布时隐藏公告区域。

### 留言与活跃

- 留言管理支持搜索、分页、公开或隐藏筛选、隐藏、恢复和永久删除。「禁言与用户」支持限时或永久禁言与解禁，可查看账号、IP 封禁状态。禁言只限制聊天发言。
- 一条留言最多 1000 字。普通用户发言冷却 10 秒，删除留言或重启不会重置冷却。管理员免冷却。
- 公开身份显示上次主动使用的相对时间，最多精确到分钟，超过一周合并展示。登录、打开聊天、手动刷新、公开发言和互动更新活跃时间。后台轮询和匿名发言不刷新公开活动。匿名留言对玩家隐藏身份、称号和活跃信息，管理员仍可追溯。
- 前端 2.14 首次取最近 50 条，最新在下。向上翻页每次增加 50 条，最多同时显示 200 条。聊天页前台可见时约每 5 秒同步，离开即停止。翻阅历史时显示新消息数，回到底部或自己发送后显示最新内容。

### 保留与清理

- 升级后自动清理默认关闭。建议先备份 SQLite 数据库，再检查默认的 30 天和 10000 条是否合适。保留天数可选 1、3、7、15、30、90 天或永久，条数可选 1000、5000、10000、50000、100000 或不限。任一有效限制超出时，从最早的公开留言开始删除，直至同时符合两项限制。隐藏留言不参与统计和删除。永久加不限时不会删除留言。
- 勾选自动清理并保存后，每天北京时间 04:00 执行，调度精度约 1 分钟。停机错过执行时间时，重启后按当前规则补做一次。可查看上次执行时间和删除数。
- 手动执行前先保存设置，点「预览数量」，再点「立即清理」并确认。预览与管理员、规则和候选留言绑定，5 分钟内一次有效。遇到 HTTP 409 请重新预览。手动清理可以单独执行，不会开启定时任务。**被删除的留言和关联赞踩无法从管理页面找回。**

### 账号会话

建议给 v2 服务器设置独立且长期固定的随机 `SESSION_SECRET`。留空时服务每次启动生成临时值，重启后已保存的登录需要重新验证密码。`SESSION_TTL_HOURS` 默认为 720 小时（30 天），可设 1 至 8760 小时。前端只有用户选择「记住此设备」才保存登录令牌，重载后向同一服务器验证。退出时服务器持久化令牌摘要及失效时间。请勿将密钥、会话或数据库提交到版本库。

### 接口与测试

- `POST /api/chat/activity` 记录主动活动。`GET /api/chat/messages` 按 `limit` 分页，向前翻页用 `before + beforeId`，增量读取用 `since + sinceId`。请求可携带上次同页的 `snapshot`，未变化时省略消息数组并返回 `unchanged: true`。`announcement` 始终是已发布快照或 null。`POST /api/chat/messages` 发送留言。
- `GET /api/admin/chat/config` 读取公告草稿、已发布内容、清理规则和计数。`POST` 保存清理设置。`POST /api/admin/chat/announcement` 的 `action` 支持 `draft`、`publish` 和 `withdraw`。
- `POST /api/admin/chat/cleanup/preview` 预览，`POST /api/admin/chat/cleanup` 提交 `previewToken`。
- `GET /api/admin/chat/messages` 分页查询。`POST/DELETE /api/admin/chat/messages/:id` 更改状态或删除。`POST /api/admin/chat/users/:id/mute` 接受 `action: mute/unmute`、`duration: 30m/12h/7d/permanent` 和可选 `reason`。
- 首次重启自动追加数据库字段，不需要手工建表。可通过 `DATABASE_PATH` 指定隔离测试数据库路径。
- 数据库和 HTTP 测试：安装依赖后执行 `npm test`；推荐使用 Node.js 22，原生 SQLite 模块必须与运行时版本匹配。
- 可选浏览器回归测试：准备 Playwright 和 Chromium 后执行 `npm run test:ui`（`scripts/admin-ui-check.cjs`）。可用 `PLAYWRIGHT_MODULE` 指定已有 Playwright 模块路径，用 `PLAYWRIGHT_CHANNEL=msedge` 使用已安装的 Edge。测试启动回环地址上的临时服务和内存数据库，覆盖管理网站四个页面及移动布局，不访问线上服务。截图默认保存在系统临时目录的 `arcadia-admin-ui`，可通过 `ADMIN_SCREENSHOT_DIR` 覆盖。

旧版 v1 上传样例位于 `test/example-item.json`。服务启动后可以测试：

```bash
curl -X POST https://你的域名/api/items \
  -H "Content-Type: application/json" \
  --data-binary @test/example-item.json
```
