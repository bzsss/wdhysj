# 花园挂机 · 自建平台

自己的一套挂机站：用户注册、绑定游戏账号、启动/停止、按时长计费、运行日志、管理后台。
Node 22 单进程 + 内置 SQLite，零第三方依赖。

```
site/
├── server.js            HTTP 入口 + 路由
├── lib/db.js            表结构（用户/会话/账号/运行/流水/设置 + token_bundle 票据缓存列）
├── lib/auth.js          scrypt 口令 + 会话 Cookie
├── lib/engine.js        兼容入口：模块注册 / 配置解析 / 新运行器转发
├── lib/engine-v2.js     新运行器：取消 / 超时 / 重连 / 限频处理
├── lib/gateway-v2.js    新网关：登录链 / GS WebSocket / 票据校验
├── lib/gateway.js       旧网关实现，保留作回滚参考
├── lib/miniws.js        零依赖 WebSocket 客户端（TLS/plain、掩码、分片、二进制帧）
├── lib/proto.js         v5 加密（AES-256-CBC + HMAC-SHA256 fullSignature）、mo 协议、HTTP 封装
├── lib/modules.js       16 个挂机模块（参数从游戏客户端 JS 提取）
├── lib/scheduler.js     队列 → 并发 → 每分钟扣费 → 收尾
├── public/index.html    用户控制台（单套界面：总览/设置/日志/账号/兑换码）
├── public/app.css       花园主题样式（移动端优先、深/浅双主题）
├── public/app.js        控制台逻辑（?demo=1 演示数据，不发请求）
├── public/config-schema.json  设置卡片与字段定义（70 卡）
├── public/admin.html    管理后台
├── data/app.db          运行后自动生成
└── start.cmd            双击启动
```

启动：`start.cmd`，或 `node server.js`。默认 `http://127.0.0.1:8088`。
界面已统一为 site 一套（2026-12-20 重规划）；console-v2 为独立实验应用，不再并行维护界面，避免双开抢游戏会话。设置按日常/种植/订单/社交·公会/宠物/活动分组，付费/消耗项明确标注默认关闭，保存后回读校验。
首次启动自动创建管理员 `admin` / `admin12345`，登录后到 `/admin` 改掉。

---

## 已经真实跑通的（2026-10-25 全链实测）

| 能力 | 状态 | 说明 |
|---|---|---|
| 注册 / 登录 / 会话 | 可用 | scrypt 加盐，HttpOnly Cookie，14 天 |
| 用户余额 / 流水 | 可用 | 每笔变动都落 `ledger` |
| 绑定游戏账号 | 可用 | 软探测 v2 登录；可一并提交抓包票据 bundle |
| 启动 / 停止 / 排队 | 可用 | 队列 + 每用户并发上限 |
| 按时长计费 | 可用 | 每分钟扣 1 分钟，扣到 0 自动中断并落记录 |
| 运行日志 | 可用 | 每次运行独立日志，含引擎每一步 |
| 管理后台 | 可用 | 用户、充值/扣减、禁用、全部账号与运行、全局设置 |
| **游戏网关** | **已接入** | 完整 v5 登录链 + gs WebSocket，在线时长服务器端累计 |
| **挂机模块** | **已接入** | 16 个模块循环执行，单模块失败不中断，断线自动重连 |
| **票据缓存** | **已接入** | gsToken/rpToken/uuid 等 11 字段存 `accounts.token_bundle`，每轮回存 |

端到端验证记录（run#2）：缓存票据 1 秒直连 gs → `index.login OK（63 个数据块）`
→ 7 模块 × 3 轮循环 → 在线时长 1.24h → 1.26h 持续累计 → 手动停止，计费 2 分钟。

## 2026-12-03 运行核心重写

- `scheduler.js` 与 `engine.js` 的公开 `runEngine()` 入口已转到 `engine-v2.js`；新运行器使用 `gateway-v2.js`。
- 账号、计费、管理页面和现有模块 ID / 配置结构保持兼容。游戏操作模块继续使用 `modules.js`、`modules2.js`、`modules3.js` 中的实现。
- 新网关增加请求超时、响应大小上限、票据字段校验、唯一请求 ID 和容错读取抓包文件；WebSocket 握手现在校验 101 状态与 Accept 值，并默认验证 TLS 证书。
- 土地模块的收获等待现按配置在种植前完整等待；种植结果优先按刷新后的地块状态核对，取不到状态时明确记录为未核对。
- 本次没有启动游戏或连接游戏服务器。旧版历史实跑记录不代表新版登录链和模块已在当前环境复验。

## 登录链（gateway.js，协议来源：真机抓包逆向）

```
1. POST api.*.cn/pack/queryPackageConfig     设备注册（deviceId + session0）
2. POST api.*.cn/game/queryInitParams        注册 uuid（一次性，来自原生 SDK）
3. POST moac.*.cn/account/login/username/v5  v5 加密账密 + fullSignature → content/signature
4. POST api.*.cn/game/login                  302 URL → rpToken + open_id
5. POST hygnhf*.babigame.cn/gw               mo 加密 index.login → gsToken + gsIdx
6. wss hygnhf*.babigame.cn:55975/?sgid=…     mo 帧 index.login → 全量数据
```

v5 加密：`aesKey = SHA256(md5hex(deviceId+nonce+ts))`，AES-256-CBC，
`fullSignature = HMAC-SHA256(deviceId, canonical)`。
mo 协议：`enCharCode` = charCode^119，`sign = MD5(a+"smallaitt")`，
ws 帧 `$#|#$` + `{"e":"request","d":{"r":"gs","p":{sign,a,l},"k":"ws|ts|rand"}}`。

## 运行模型（与商业挂机站一致）

```
登录一次 → 循环执行模块（默认 60s 一轮）→ 每分钟扣费 → 余额耗尽/手动停止
```

- 单模块异常只记日志，不中断整个 run（反外挂 5000 之类下轮自动重试）
- ws 断线自动用当前票据重连；重连失败才结束 run 并记 failed
- 票据每轮回存 db；下次启动直接复用，失效则走全链刷新

## 票据从哪来

`uuid` 由原生 SDK（libnscsdk.so 自带 TLS 栈）生成，一次性，本地无法派生。
获取方式：模拟器冷启动游戏（`pm clear` + 重登）+ mitmproxy 抓包，
从 `gs-ws.jsonl` 最后一条 `index.login` 帧提 gsToken、`game-login.jsonl` 提 rpToken。
`watch_dir` 设置项指向抓包目录后，游戏在跑时 token 自动热更新。

## 模块清单（modules.js，接口名与参数均从游戏客户端 JS 提取）

`lazySync` 数据同步 · `butler` 管家结算 · `harvest` 一键收获 · `water` 一键浇水
· `plant` 一键种花 · `landSpeedup` 土地加速（看广告/免费）· `friendSteal` 好友偷花
· `friendVisit` 好友遍历 · `forest` 能量森林 · `waterwheel` 水车水桶 · `orders` 顾客订单
· `dailySign` 每日签到 · `tasks` 每日任务 · `mail` 邮件一键领 · `freeWater` 免费水滴
· `randomEvent` 随机事件 · `pets` 喵屋喂猫 · `heart` 在线心跳

模块对 DS 响应做了结构解析：`taskDly` 的任务表、`frd.enter` 的好友 uid、`zoo.enterZoo`
的宠物档位、`randomEvent` 的 eventId 都按实测路径抽取，找不到再回退扫描。

## 配置（对齐商业挂机站的账号级配置项）

- **账号级模块开关**：每个账号可单独勾选 18 个模块的开关（配置页「启用账号独立配置」，
  取消即跟随全局）。保存在 `accounts.module_ids`。
- **高级参数**（每个账号 + 全局默认，保存在 `accounts.opts`）：
  - `intervalMs` 轮询间隔（默认 60000）
  - `delayMs` 模块/子步骤间隔（默认 1500，反外挂，别调太小）
  - `stealLimit` 好友偷花人数上限（默认 30）
  - `orderRounds` 订单每轮完成次数（默认 3）
  - `adSpeedup` 土地看广告一键加速（默认开）
  - `feedPets` / `strokePets` 喵屋喂猫 / 撸猫（默认开）
  - `collectTypes` 能量森林收取类型（默认 [1,2,3]）
  - `freeWaterIdx` 免费水滴档位（默认 [1,2,3]）
- **登录票据管理**：每张卡可查看缓存摘要、粘贴 JSON 导入（至少含 gsToken）、清除缓存。
  摘要只回显 gsToken/rpToken 前 6 位，票据本体不外露。
- **修改密码**：`POST /api/me/password`。
- **管理员设置**：并发上限、注册赠送、默认模块（模块多选）、`watch_dir`（抓包目录，
  游戏在跑时 token 热更新），数组存 JSON、逗号串兼容。

## 已知限制

- uuid 一次性：全链刷新需要重新抓包（或游戏在跑时从 watch_dir 热更新）
- 同一 gs token 同时被游戏客户端和 daemon 连接会互相踢，测试时先关游戏
- 官方账号服务器有频率限制，别拿真号反复试
- 收获过快会触发游戏反外挂（错误码 5000），模块间已加 1–2s 间隔
- 好友偷花人数取决于账号实际好友列表（DS 解析），空列表时自然跳过
