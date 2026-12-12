# ArcadiaItemWorkshop v2 Server

阿卡狄亚物品创意工坊的 SQLite API 底座，面向 Debian 12 + 宝塔 Nginx 部署。

## 当前功能

- 严格验证 `arcadia-item` v1 JSON；
- 验证七个分类和十个标准内容标签；
- 拒绝未知字段、危险脚本内容和超大请求；
- 条目列表、搜索、分类筛选、分页、详情和上传；
- 举报去重；同一来源对同一条目只能计数一次；
- 达到 5 个有效举报后自动隐藏，数据库保留记录供以后审核；
- `/admin` v2 管理网站，支持桌面侧栏与手机底部导航，所有静态资源均由本服务提供；
- 用户注册和登录；管理员可通过接口管理用户角色；
- 世界书本体与创意工坊两个模块的条目同步接口，保存蓝绿灯策略、触发词、顺序和完整内容；
- SQLite WAL 模式，适合单机轻量服务。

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
6. 更新时在 v2 仓库运行 `git pull --ff-only origin main`，按需更新依赖，仅重启 v2 进程并检查健康接口。

管理网站仅通过受信任的 HTTPS 入口访问。`/admin` 显示 7/30 天注册与留言趋势、最近注册和待审核统计；`/admin/users` 支持搜索、封禁和权限管理；`/admin/content` 编辑世界书、工坊与审核队列；`/admin/chat` 管理留言与禁言。管理网站使用同源 HttpOnly Cookie，不依赖酒馆前端。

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

进程环境变量优先于 `.env`。PM2 已保留旧来源配置时，仅修改文件不足以更新进程。确认代理按上面配置后，可用 `HOST=127.0.0.1 ALLOWED_ORIGINS= TRUST_PROXY=true pm2 restart <v2进程名> --update-env` 更新已有进程，进程名以 `pm2 status` 为准。同步更新宝塔的启动配置，避免下次启动恢复旧值。历史回环记录显示「待更新」，真实地址在玩家下次登录或访问接口时记录。

### 玩家账号 HTTPS 直连（可选）

保留 `HOST=127.0.0.1` 和管理站点反代。默认不启用公网监听。如需让酒馆账号不经反代直连，在 **v2 的服务器本地** 配置全部三个环境变量；未启用时三个都留空。

- `DIRECT_HOST`：服务所在网卡可绑定的独立 IPv4 地址，不能是通配地址或管理监听地址。若公网 IP 由 NAT 映射，此处填写实际网卡地址。
- `DIRECT_TLS_CERT`：PEM 证书链的绝对路径。证书必须受玩家浏览器信任，且 SAN 包含客户端实际访问的公网 IP，不是仅签给域名的证书。
- `DIRECT_TLS_KEY`：对应私钥的绝对路径，仅授权服务运行用户读取。证书和私钥放在仓库外，续期后重启 v2 加载新证书。

该监听与本机 HTTP 入口共用 `PORT`（默认 9191），只允许 `/api/health` 和 `/api/auth/` 下的 `register`、`login`、`me`、`logout`，仅使用 Bearer，不接受代理头或后台 Cookie。先确认本机监听正确，再单独放行该接口的 TCP 端口，从外部使用 `curl -fsS https://<公网IPv4>:9191/api/health` 验证证书和服务名称。不要开放管理用的 HTTP 监听，勿关闭证书校验。直连时客户端网络工具可看到目标 IP。

数据库文件和 WAL 文件需要一起备份；备份前建议短暂停止 Node 服务。

## API

- `GET /api/health`
- `GET /api/items?q=关键词&category=武器&limit=30&offset=0`
- `GET /api/items/:id`
- `POST /api/items`
- `POST /api/items/:id/report`，请求体：`{"reason":"举报理由"}`

## 聊天与管理

- 后台首页新增「聊天管理」入口，独立页面为 `/admin/chat`。
- 留言管理支持搜索、分页、公开/隐藏筛选、隐藏、恢复和永久删除。
- 「禁言与用户」视图支持查看活跃状态、禁言原因和到期时间，以及已有账号/IP 封禁状态。
- 管理员可以在后台或酒馆脚本的消息按钮中禁言普通用户，支持限时/永久禁言及后台解禁。禁言仅限制聊天发言，不等同于账号封禁。
- 普通用户发言冷却 10 秒，服务端事务检查并持久化；管理员免冷却。删除留言或重启服务不会重置冷却。
- 登录、手动刷新、打开聊天、发送和互动更新活跃时间；后台聊天轮询不刷新活跃时间。20 分钟内显示绿点，超时显示红点。
- 公共接口最多返回最近 200 条可见留言；前端内存和 DOM 同样最多保留 200 条，不在本地存储留言。服务器保留历史记录供管理员分页审查，不自动删除。
- `/api/chat/activity`（POST）记录主动活动；`/api/chat/messages`（GET/POST）读取/发送留言。
- `/api/admin/chat/messages`（GET）分页查询；`/api/admin/chat/messages/:id`（POST/DELETE）更改状态/删除。
- `/api/admin/chat/users/:id/mute`（POST）接受 `action: mute/unmute`、`duration: 30m/12h/7d/permanent` 和可选 `reason`。
- 首次重启自动追加数据库字段，不需要手工建表。可通过 `DATABASE_PATH` 指定隔离测试数据库路径。
- 数据库和 HTTP 测试：安装依赖后执行 `npm test`；推荐使用 Node.js 22，原生 SQLite 模块必须与运行时版本匹配。
- 可选浏览器回归测试：准备 Playwright 和 Chromium 后执行 `npm run test:ui`（`scripts/admin-ui-check.cjs`）。可用 `PLAYWRIGHT_MODULE` 指定已有 Playwright 模块路径，用 `PLAYWRIGHT_CHANNEL=msedge` 使用已安装的 Edge。测试启动回环地址上的临时服务和内存数据库，覆盖管理网站四个页面及移动布局，不访问线上服务。截图默认保存在系统临时目录的 `arcadia-admin-ui`，可通过 `ADMIN_SCREENSHOT_DIR` 覆盖。

标准上传样例位于 `test/example-item.json`。服务启动后可以测试：

```bash
curl -X POST https://你的域名/api/items \
  -H "Content-Type: application/json" \
  --data-binary @test/example-item.json
```
