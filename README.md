# RNGdle Automation

Astro 控制台与 Cloudflare Workers 每日自动化服务。每天在 UTC `01:00` 执行 RNGdle roll，可选生成并提交诗歌，再通过 Cloudflare Email Service 发送结果邮件。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Insouciant21/RNGdle-Automation)

![RNGdle Control](docs/control-page.png)

## 功能

- Astro SSR 控制台：Overview、Logs、Authentication，由 Cloudflare Access 统一接管登录（邮箱/Passkey/IdP 由 Access 策略决定，无自建密码）
- 同源 `/api/*` 与邮件预览接口，实际邮件与预览使用同一模板
- 邮件通过 Workers 原生 `send_email` 绑定发送，无需 SMTP 主机或应用密码
- SQLite Durable Object 关系表持久化 Cookie、45 天每日状态、静态脚本元数据缓存与最近 2,000 条日志（首次启动自动从旧版 KV 键平滑迁移）
- Cloudflare Workflows（`DailyWorkflow` / 工作流名 `rngdle-daily`）驱动每日 `roll → poem → email` 阶段编排与确定性等待/唤醒，独立 DO Alarm **只负责回赞轮询**；Cron Trigger（`0 1 * * *` 创建当日实例、`5 * * * *` 每小时第 5 分钟看门狗兜底）确保实例存在并自愈异常状态；每个阶段独立持久化和重试
- 产生外部副作用的操作（roll/诗歌/邮件阶段、magic link 登录、回赞、成就刷新、人工发信与导入）在 Durable Object 内串行执行；每次阶段执行在 `days` 行内持久化带唯一 token 与过期时间的执行权（`inFlight`），外部提交与草稿落库前校验 token，过期旧执行者不能覆盖新结果。Settings 保存与暂停/恢复使用短事务，不会被长时间模型调用阻塞；Astro SSR 页面通过同 Worker RPC 读取 DO 数据（页面身份由 Access 中间件直接校验 JWT，不走 HTTP 回环）
- 登录失效时暂停任务并提示重新认证，支持控制台手动提交 magic link 或通过 Cloudflare Email Routing（Outlook 规则转发）自动解析续期（仅在当前会话确实失效时才消费链接，避免抢占本人浏览器登录）
- 结构化 JSON 日志输出至 Workers Observability；登录认证与暴力破解防护由 Cloudflare Access 边缘策略承担
- 回赞：轮询新的 `heart_received` 通知，为对方最近 7 天内的 roll 回点一次心；首启建立基线（内置默认开启，可通过 `RETURN_LIKES_ENABLED` 关闭）
- 使用 Cloudflare Workers AI 原生 `AI` 绑定经 AI Gateway（`rngdle-automation`）作诗（无需任何模型 API Key）：关闭响应缓存、开启 Gateway 可观测性，生成后先经词块/变体严格校验，再由独立上下文的模型审稿把关
- 成就与称号：只读拉取 `GET /api/users/<displayName>/achievements`，在日报邮件与 Control `Overview` 卡片展示当前佩戴称号、今日新解锁成就（排除 `backfill` 历史补发）、诗歌累计与连续天数进度（零 Workers AI 消耗）
- 可选的 Bot 私聊日报。通过 Bot Gateway 绑定 QQ 或 Telegram 私聊，发送每日号码、稀有度、EP 和已提交的诗歌。

## 本地开发

使用 [mise](https://mise.jdx.dev/getting-started.html) 管理本地 Node.js 和 pnpm，并提供开发、测试、构建及部署任务。Node.js 版本读取 `.node-version`，pnpm 版本读取 `package.json` 的 `packageManager`，本地无需启用 Corepack。

```bash
mise trust
mise install
mise run install
mise run test
mise run build
```

`mise tasks` 可查看所有命令；`mise run test:e2e` 运行浏览器测试，`mise run check` 运行类型检查（`astro check`）、单元测试和浏览器测试，`pnpm run check` 可单独执行类型检查。开发、测试、构建及部署任务会先安装锁文件中的依赖。

浏览器测试使用独立 workerd 与临时 SQLite 存储，不访问真实邮件收件人、LLM 或 RNGdle 账号。若未安装 Chromium，先运行 `mise run browsers:install`。

浏览器测试还需要 Chromium 的系统运行库；Debian/Ubuntu 可用 `mise run browsers:install --with-deps` 一并安装。

如需本地连接真实服务，将 `.dev.vars.example` 复制为 `.dev.vars` 并填写账号及值，然后运行 `mise run dev`。本地也使用 workerd 与 Durable Object；`send_email` 绑定默认只把邮件写入本地模拟文件，不会真正投递。`.dev.vars`、`data/`、`backups/` 均已被忽略。

## 运行行为

### 调度架构：DailyWorkflow 与独立回赞 Alarm 分离

为避免同一任务同时被 DO Alarm 与 Workflow 两套引擎驱动导致重复执行，两条调度链完全分离：

- **每日阶段编排（Cloudflare Workflows）**：Worker 导出 `DailyWorkflow extends WorkflowEntrypoint`（绑定 `env.DAILY_WORKFLOW`，工作流名 `rngdle-daily`，`exportName: "DailyWorkflow"`，`concurrency.limit: 1`，成功/失败实例保留 3 天 / 7 天，不绑定 Workflow 自身的 schedules，纯由代码创建实例）。
  - **实例 ID 与创建**：实例 ID 固定为 `daily-YYYY-MM-DD`（UTC 日期），通过 `DAILY_WORKFLOW.createBatch` 幂等创建（错误码 `10405` 已存在、`10415` 批内重复视为正常，不报错）。
  - **Cron `0 1 * * *`**：每天到点创建当日 `daily-YYYY-MM-DD` 实例（若此前因异常处于 `errored`/`terminated` 状态则调用 `instance.restart()` 重启）。
  - **Cron `5 * * * *`（每小时第 5 分钟看门狗，即每天 `HH:05` 触发，不是每 5 分钟触发一次）**：读取主 DO（`AUTOMATION.getByName("primary")`）的 `workflowWatchdogSnapshot(date)`：仅当**未暂停、已认证、已过当日计划时间且当天未达终态**时才调用 `ensureDailyWorkflowForDate`（`restartComplete: true`）创建/重启实例；同时调用 `ensureLikesAlarm()` 校准回赞 DO Alarm（暂停、未认证或回赞关闭时删除 Alarm）。若某次恢复创建失败（如 02:05 失败），下一次看门狗要等到 03:05；而日常操作触发的唤醒/恢复由下面的即时路径负责。看门狗本身永不抛出异常。
  - **立即唤醒（`wake` 事件）**：Control 保存 Settings、`resume`/`pause`、magic link 登录成功后，DO 会向当日实例发送 `{ type: "wake", payload: { reason } }` 事件（`sendEvent` 失败或实例不存在时静默忽略）；`resume`、登录成功，或当日 `delivery_unknown` 被人工补发遭明确拒绝后重新进入非终态 `email_pending` 时，还会立即调用 `ensureTodayWorkflow`（先由 DO 校验当天未暂停、已认证且**当天记录仍为非终态**，再以 `restartComplete: true` 调用 `ensureDailyWorkflowForDate`），把此前因 `auth_required` / `delivery_unknown` 已正常 `complete` 的实例重新 `restart()` 拉起，无需等下一个整点 `:05` 看门狗；仍处于 `success` 或未解除的 `delivery_unknown` 终态以及暂停/未认证状态绝不会重启已完成实例。
  - **Workflow 循环（`src/cloud/workflow-loop.js`）**：每轮迭代先执行 `step.do("plan-i", ...)` 通过同 Worker RPC `readWorkflowState(date)` 读取状态：
    - `finish`（当天已达 `success` / `delivery_unknown` 等终态，或 UTC 日期已过）：立即正常结束实例。
    - `execute`（到点且当前阶段可执行）：执行 `step.do("execute-i-<stage>", ...)` 调用 `runWorkflowStageStep(date, stage, attemptKey)` RPC。DO 内部仍会校验暂停/认证/UTC 日期/重试截止时间/`inFlight` 租约和 `expectedStage`，因此即便多个实例并发或重复唤醒，也只有持有有效租约的一步能真正发起外部请求。
    - `wait`（未暂停但未到重试时间、已暂停、未认证或有活跃租约）：执行 `step.waitForEvent("wake-i", { type: "wake", timeout })` 挂起等待。`timeout` 始终夹在 `1s` 与 **15 分钟**之间（**绝不传 `0`**，workerd 对 `0` 会当作 24 小时处理）；超时抛出的 `WorkflowTimeoutError` 或普通瞬时等待错误会被捕获并进入下一轮 `plan-<i+1>` 重新读取状态（15 分钟上限保证即使错过一次 `wake` 事件也能自愈）。
  - **确定性重放约束**：`runDailyWorkflowLoop` 不在 `step.do` 外调用 `Date.now()` / `new Date()` / `Math.random()`；所有 step 名称只由 `iteration` 和已 memoize 的 `plan` 输出决定；瞬时 RPC 失败在循环内 `step.sleep("30 seconds")` 后重试，不会直接把整个实例打成 `errored`。`pause` / `terminate` / `restart` / `delete` 以及 `NonRetryableError` 等引擎控制错误会被识别（`isEngineControlError`）并**立即重新抛出**交给引擎处理；`step.sleep` 的错误一律不吞掉，避免失去延迟的空转循环。
  - **本地行为说明**：本地 Miniflare/workerd 默认**不会自动触发 Cron Trigger**。本地开发或调试 Workflow 时可通过管理 API 或脚本手动触发 scheduled 事件（如 `cf` / Miniflare 的 scheduled 测试入口），或在本地 preview 中点击 `resume` 触发 `ensureTodayWorkflow` 创实例。
- **回赞轮询（独立 DO Alarm）**：`Automation.alarm()`（DO 闹钟）**只调用 `tickReturnLikes()`**，绝不执行 `roll`/`poem`/`email` 阶段。`nextReturnLikeAlarmAt` 按 `RETURN_LIKES_POLL_MINUTES`（下限 10 分钟）和 `social.lastCheckedAt` 计算下次回赞时间：仅当**回赞已开启（`RETURN_LIKES_ENABLED`）且未暂停、已认证**、但从未轮询或 `lastCheckedAt + interval` 已到期时设为约 1 秒后触发；若尚未到轮询间隔则设为 `lastCheckedAt + interval`。回赞关闭、暂停、未认证（含工作流或验证发现会话失效的时刻立即 `deleteAlarm()`）或配置无效时一律调用 `deleteAlarm()` 清除闹钟。
- **UTC 日期**：每日任务固定在 UTC `01:00`（北京时间 `09:00`）执行（`src/config.js` 中 `schedule.time`），任务日期按 UTC 计算
- RNGdle 失败 10 分钟重试，诗歌 10 分钟，邮件 1 分钟（默认重试间隔，可在 Control `Settings` 页面实时修改）
- 邮件发件人名称固定为 `RNGdle Today`，标题前缀固定为 `[RNGdle]`
- 已完成日期直接跳过；已有 roll 或诗歌会复用，不重复生成或提交
- 成就快照在工作流发邮件前只读拉取一次并写入当日 `state.days[date].achievements`，邮件重试复用同一份快照；拉取失败或超时（最多 10 秒）只记录日志、不阻塞日报发送。Control `Overview` 的成就区块可点击 `Refresh`（`POST /api/achievements/refresh`）手动刷新当天或所选日期的快照，该操作只更新本地快照、不重发邮件也不触发 roll/作诗
- 回赞生产默认开启，每 60 分钟检查一次，每天最多 10 次；同一用户的多个通知只回赞一次，已有自己的心或 roll 过旧时跳过
- 6 个部署普通变量（`CONTROL_PUBLIC_URL`、`ACCESS_AUD`、`ACCESS_ADMIN_AUD`、`LLM_MODEL`、`LLM_MAX_ATTEMPTS`、`AI_GATEWAY_ID`）在 `cloudflare.config.ts` 声明并随部署同步；其余 10 个运行参数存储在 Durable Object SQLite 中，直接在 Control `Settings` 页面修改并立即生效；敏感凭证由 Workers Secrets 提供
- 控制台认证：浏览器通过 Cloudflare Access 登录后持有 RS256 JWT（`Cf-Access-Jwt-Assertion` 头或 `CF_Authorization` Cookie）；Worker 使用 `jose` 对每个请求独立校验签名、`iss`、`aud`（`ACCESS_AUD`）、`exp`、`iat`、`sub` 与 `type === "app"`，浏览器 API（`/api/*` 与 `/preview/*`）写操作额外要求严格同源 `Origin` 与由 JWT 派生的 `HMAC-SHA256` CSRF Token。登出指向 `/cdn-cgi/access/logout`（Access 全局会话登出）
- 邮件结果不确定时不盲目重发：调用邮件发送绑定前先持久化 `deliveryState: "sending"`。明确被邮件服务拒绝（非超时、非连接/服务中断）的错误按邮件重试间隔正常重试；超时、连接重置、DO 实例中断，或下次执行发现上次残留的 `sending` 状态且已无活跃执行权时，状态转为 `delivery_unknown`（Overview 显示 `Check email delivery` / `Unconfirmed — verify before resending`）并**停止自动重发**，由人工核对后手动发送；系统不承诺严格一次投递
- 失败告警双通道：平台侧 Cloudflare Observability Threshold Monitor 监听结构化日志 `event = "workflow_stage_failed"`；代码侧对同一阶段连续失败达到 **≥2 次且首次失败距今 ≥30 分钟** 时发送一次去重纯文本告警邮件到 `MAIL_TO`（`failureAlertAttemptedAt` 在调用邮件绑定前原子落库，同一连续失败段最多一封）。阶段成功/进入下一阶段、`auth_required`、`delivery_unknown`、跨 UTC 日或在 Settings 中由 `poem_pending` 切到 `email_pending` 时重置连续失败计数与去重标记；`workflow_auth_required`（走既有登录失效通知）与 `workflow_delivery_unknown`（停止自动重发）分别以 `retryable: false` 记录独立事件，不计入 `workflow_stage_failed`


### Cloudflare Access 认证（浏览器与 `/__admin` 双层隔离）

生产控制台不再使用自建密码或 `ADMIN_TOKEN`，全部由 Cloudflare Access 在边缘和 Worker 双层保护：

| 应用 | 覆盖域名与路径 | 策略与凭证 | Worker 校验 |
| --- | --- | --- | --- |
| **App A — 浏览器控制台** | `rngdle.moeblue.top`（覆盖 `/`、`/settings`、`/api/*` 等全部非 `/__admin` 路径；更具体的 App B 优先匹配 `/__admin`） | 复用现有 Access 策略（用户邮箱 / Passkey / IdP，邮箱配置留在 Cloudflare 账户策略内，不写入仓库） | `Cf-Access-Jwt-Assertion` 或 `CF_Authorization` Cookie 中的 RS256 JWT，`aud` 等于 `ACCESS_AUD`，`sub` 非空（用户身份，`common_name` 为空） |
| **App B — 管理 API** | `rngdle.moeblue.top/__admin` 与 `rngdle.moeblue.top/__admin/*` | 专用 `non_identity` Service Auth 策略，只允许指定 Access Service Token；浏览器匿名访问在边缘直接 403 | RS256 JWT，`aud` 等于 `ACCESS_ADMIN_AUD`，`common_name` 非空且 `sub === ""`（Service Token 身份），**不接受浏览器用户 Cookie** |

- **JWKS 与缓存**：`src/access-auth.js` 在模块级单例创建 `createRemoteJWKSet("https://insouciant21.cloudflareaccess.com/cdn-cgi/access/certs")`（默认 10 分钟缓存、30 秒未命中冷却、5 秒请求超时）。JWKS 拉取失败/超时返回 **503 fail-closed**，不会退化为放行或误报 401。
- **CSRF 与 CSRF 头来源**：浏览器写请求（非 `GET`/`HEAD` 的 `/api/*` 与 `/preview/*`）必须带严格等于请求 origin 的 `Origin` 头（拒绝缺失或 `null`），`Sec-Fetch-Site` 若存在必须为 `same-origin` 或 `none`，且 `X-CSRF-Token` 必须等于从已验证 JWT 派生的 `HMAC-SHA256(SHA256(JWT), "rngdle-csrf-v1:<aud>:<sub>")` Base64URL 摘要。派生过程无额外 Secret，无状态、不可跨令牌复用。
- **内网上下文防伪造**：`src/worker.js` 在调用 DO `.fetch()` 前剥离所有客户端传入的 `x-rngdle-*` 头以及 `cf-access-jwt-assertion` 头，并写入已验证的内部头 `x-rngdle-access-kind`、`x-rngdle-access-subject`、`x-rngdle-csrf-token`、`x-rngdle-auth-expires`（常量定义见 `src/access-auth.js` 的 `INTERNAL_HEADERS`）。外部请求只能通过 Worker 入口访问 DO（RPC 与 `.fetch()` 走同 Worker 绑定，不经公网）。
- **本地开发隔离**：
  - `astro dev`（仅 `!isPreview && mode === "development" && NODE_ENV !== "production"`）会注入 `ACCESS_LOCAL_DEV_MODE=1`；当请求目标主机为回环地址（`localhost`/`127.0.0.1`/`[::1]`）、`CONTROL_PUBLIC_URL` origin 与请求 origin 完全一致、且未配置 `ACCESS_LOCAL_JWKS_JSON` 时，允许本地开发身份直接访问（无需本地密码或 JWT）。非回环地址或跨 origin 请求一律拒绝。
  - E2E 测试预览（`scripts/preview-test.mjs`）每次运行生成一次性 RS256 密钥对，注入本地公钥 `ACCESS_LOCAL_JWKS_JSON` 并要求测试端用私钥签发**真实 JWT** 访问，完整验证浏览器/管理员隔离与 CSRF 链路。
  - `scripts/deploy.mjs` 的 `verifyBuildOutput` **硬拒绝**任何 `ACCESS_LOCAL_*` 绑定，并校验生产 `ACCESS_AUD`/`ACCESS_ADMIN_AUD` 严格等于 `runtimeVars` 入库值。
- **旧密码 Secret 已退役**：旧版自建密码和回滚凭证 `CONTROL_PASSWORD` 与 `ADMIN_TOKEN` 已从线上 Worker 删除（代码也不读取这两个变量；`splitWorkerBindings` 的白名单同样不包含它们）。当前线上保留的 4 个 Secret 为 `RNGDLE_EMAIL`、`MAIL_FROM`、`MAIL_TO`、`INBOUND_AUTH_TO`（若启用了入站转发白名单，还可能配置可选的 `INBOUND_AUTH_FROM`）。CLI 管理接口只通过 Access Service Token 鉴权（`--bearer` / `ADMIN_SEND_BEARER=1` 是供回滚到仍保留旧 `ADMIN_TOKEN` 的历史 Worker 版本时使用的逃生开关，当前线上版本不会接受 Bearer Token）。

## 管理与备份

管理工具通过 `/__admin/*` 和 Cloudflare Access Service Token 访问。Service Token 的 `clientId` / `clientSecret` 保存在被 `.gitignore` 忽略、权限严格 `0600` 的 `data/cloudflare-access-client.json`（可用 `ACCESS_CLIENT_CREDENTIALS` 指定其他路径，`ADMIN_ORIGIN` 临时覆盖目标地址，或在 `data/cloudflare-admin.json` 中仅保存 `{"origin": "https://rngdle.moeblue.top"}`）。CLI 默认**不发送**旧 `Authorization: Bearer`；仅在显式传 `--bearer` 或设置 `ADMIN_SEND_BEARER=1`（用于回滚到旧版 Worker）时才会附带。旧版 `/__migration/*` 路由与 `MIGRATION_TOKEN` 已不再支持。

```bash
mise run cloudflare status
mise run cloudflare pause
mise run cloudflare resume
mise run cloudflare backup backups/workers.json
```

备份包含配置、DO 运行时设置覆盖（`runtimeOverrides`）、Cookie、每日状态和回赞去重记录。恢复时先向空 Worker 导入（初始保持暂停）再执行 `resume`。注意 `import` 的“空目标”判定条件具体是：无既往 `importedAt` 导入标记、无已保存的每日状态（`days`）且 `settings_overrides` 为空——若目标只登录过或只有 Cookie/认证记录但尚未跑过 roll、没改过 Settings，仍会被视为“空目标”而允许导入（并覆盖原有 Cookie、将 `meta` 重置为 `paused: true, importedAt: <now>, authenticated: null`）。因此执行 `import` 前务必先核对目标环境（`status` 确认 `latestDate` 为 `null`）。控制台登录不存储任何密码哈希，旧备份中的 `auth` 键不会恢复。

### 管理 CLI 子命令参考

所有命令都可通过 `pnpm run cloudflare <子命令>`（或 `mise run cloudflare <子命令>`）执行：

| 子命令 | 方法与路径 | 副作用与说明 |
| --- | --- | --- |
| `status` | `GET /__admin/status` | **只读**。返回 `paused`、`authenticated`、`latestDate`、`latestStatus`、回赞 `nextAlarm`（DO Alarm）以及 `pitr` 状态摘要。 |
| `pitr-status` | `GET /__admin/pitr/status` | **只读**。返回独立 guard 状态（`guardActive`、`guardUnavailable`、`phase`、`operationId` 等）。 |
| `pitr-bookmark` | `GET /__admin/pitr/bookmark` | **只读**。获取 primary DO 当前 PITR 书签（本地 workerd 不支持时返回 501 `pitr_unsupported`）。 |
| `backup [file]` | `GET /__admin/export` | **只读导出业务数据**到本地 JSON（默认 `backups/workers-<UTC时间>.json`，权限 `0600`）。 |
| `pause` / `resume` | `POST /__admin/pause` / `resume` | 暂停或恢复自动化调度。`resume` 会校准回赞闹钟并向当日非终态 Workflow 发送唤醒（PITR guard 激活期间 `resume` 返回 409）。 |
| `import <backup.json>` | `POST /__admin/import` | **写入操作**：向空目标导入备份（PITR guard 激活期间拒绝）。 |
| `secrets [file] [--local] [--merge-local-vars]` | 不经过 HTTP 管理路由 | 允许上传的键集合为 5 个邮箱类 Secret（`RNGDLE_EMAIL`、`MAIL_FROM`、`MAIL_TO`、`INBOUND_AUTH_TO`、`INBOUND_AUTH_FROM`），**只写入其中非空存在的键**。取值来源：不传文件时默认读 `data/cloudflare-config.json` 并合并本地 `.dev.vars`/环境变量中的同名键；**显式传文件时默认以该文件为准不合并本地变量**，只有追加 `--merge-local-vars` 才会用本地变量覆盖（可能影响收件人地址，需留意）。不带 `--local` 时生成 `data/cloudflare-secrets.json` 后调用 `cf workers secrets bulk-edit` 上传；带 `--local` 时**先重写 `data/cloudflare-secrets.json`，再重写本地 `.dev.vars`，不上传远端**。 |
| `init <url>` / `origin <url>` | 不经过 HTTP 管理路由 | 初始化本地配置与 `0600` 凭证 origin，或更新 `data/cloudflare-admin.json` 中的 `origin`。 |
| `pitr-restore` / `pitr-undo` / `pitr-clear-guard` | `POST /__admin/pitr/*` | **破坏性/保护控制操作**，见下一节 PITR 安全协议（必须先手动 `backup`）。 |
| `verify email-binding` | `POST /__admin/verify`（`type: "email-binding"`） | 仅检查 `config.mail.send`（`send_email` 绑定）是否可调用，**不发邮件、不调模型**；不校验收发件地址格式、发件域名许可或实际投递能力。 |
| `verify rngdle` / `verify poem` / `verify email` | `POST /__admin/verify` | **有真实外部副作用，日常巡检请勿运行**：`verify rngdle` 会真实请求 `rngdle.com` 验证 Cookie（成功时会将 `meta.authenticated` 写为 `true`；若返回登录失效会把 `meta.authenticated` 置为 `false` 并删除回赞闹钟）；`verify poem` 会真实读取词库并调用远端 Workers AI 消耗配额（不会向网站提交诗歌）；`verify email` 会向 `MAIL_TO` **真实发送一封结果邮件**。 |

CLI 调用注意事项：
- **不要带浏览器 Cookie 调用 `/__admin/*`**：App B 只接受 Service Token JWT（`common_name` 非空、`sub === ""`），浏览器会话 Cookie 会被拒绝。CLI 默认走 Service Token，无需任何额外参数。
- **CLI 不会自动跟随重定向**：返回 3xx 时 CLI 直接报错（防止把 Service Token 转发到非预期地址）。若看到 302 跳到 Access 登录页，说明 `ACCESS_CLIENT_CREDENTIALS` 指向的 Service Token 无效或未被 App B 策略放行。
- `--bearer` / `--no-bearer` 在 `import` / `verify` 等子命令中可放在任意位置。
- **PITR 子命令的参数严格性不一致，切勿用 `--dry-run` 试探**：只有 `pitr-restore` 和 `pitr-undo` 会走 `runPitrMutation` 的严格参数解析（只接受 `--bookmark`/`--timestamp`（仅 restore）与 `--operation-id`/`--poll-attempts`/`--poll-interval-ms` 及布尔 `--bearer`/`--no-bearer`，拒绝未知或重复 flag）。而 `pitr-status`、`pitr-bookmark` 和 `pitr-clear-guard` **不解析参数，多余参数会被直接忽略**——例如 `pnpm run cloudflare pitr-clear-guard --dry-run` **仍会真实发送清除保护的 POST**！PITR 命令没有任何试运行（dry-run）模式，本地演练请只在隔离的 `astro dev` 环境进行。

此外可以用 Cloudflare 官方 `cf` CLI 直接导出 DO 底层完整的 SQLite 数据库文件（包含 `days`、`logs`、`asset_cache` 以及存有 `auth`/`meta`/`cookies`/`social`/`settings_overrides` 的 `kv_meta` 表），导出不唤醒 DO：

```bash
pnpm exec cf durable-objects export \
  --worker rngdle-automation \
  --class Automation \
  --name primary \
  --output backups/primary.sqlite
```

注意边界：
- 该导出读取**冷存储快照与 WAL**，近期提交但尚未落冷存储的写入可能不在导出文件内（可用 `--bookmark` 或 `--timestamp` 指定历史点）；若数据库重建不完整，CLI 仍可能写出 `.sqlite` 文件并返回 `incomplete: true`，自动化场景需检查返回结果。
- Cloudflare **没有提供把这个 `.sqlite` 文件直接导入回 DO 的官方接口**；因此 SQLite 导出定位为单实例全库快照留存与离线检查。跨 Worker/跨账号迁移与部署前备份门禁仍使用上面的 JSON `backup` / `import`。
- 平台自带的 Durable Object Point-in-Time Recovery（PITR，30 天内）会原地回滚 `"primary"` DO 的 SQLite 数据库（不修改其他 DO），若不做保护会面临回滚后旧闹钟/旧任务重跑、重复发邮件的风险。本项目提供了带**独立保护 DO** 的安全恢复协议（见下节，底层机制参考 [Durable Object PITR 文档](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api)）。

### Durable Object PITR 安全恢复、撤销与独立保护 DO

平台 PITR 只支持在**下一次 Durable Object 会话启动时**执行（`ctx.storage.onNextSessionRestoreBookmark(bookmark)` 设置恢复目标并返回一个 `undoBookmark` 撤销书签，随后需要结束当前会话以触发恢复）。本项目使用同一 `Automation` 类下的**独立命名实例 `"pitr-guard"`** 存储恢复保护记录（它位于独立的 SQLite 数据库中，**不会被恢复 `"primary"` 的回滚操作覆盖**）：

- **Guard DO 严格隔离**：`src/worker.js` 通过 `ctx.id.equals(env.AUTOMATION.idFromName("pitr-guard"))` 识别 guard 实例。Guard 实例**不实例化 `AutomationService`**（不建业务表、不跑任务、不设闹钟），只暴露 3 个窄 RPC（`pitrGuardRead` / `pitrGuardWrite` / `pitrGuardClear`）读写 `ctx.storage` KV 中的保护记录；其 `fetch` / `alarm` / 业务 RPC 一律拒绝执行。`src/worker.js` 的 HTTP 路由**只把外部请求转发给 `"primary"`**，永不把外部 HTTP 请求发给 guard 实例；`/__admin/pitr/*` 在 Worker 层要求 Access **Service Token** JWT（`kind === "admin"`，浏览器用户 JWT 会被 403 拒绝），在 DO 内还会二次检查 `x-rngdle-access-kind === "admin"`。

- **启动守卫与 Fail-Closed（故障关闭）保护**：
  - `"primary"` 构造函数在 `ctx.blockConcurrencyWhile(...)` 中读取 guard DO：
    - 若存在 guard 记录 → **总是强制 `meta.paused = true` 并 `storage.deleteAlarm()`**（覆盖任何从旧快照恢复出的 `paused: false`），然后按是否有“恢复已登记”的证据分别处理：
      - `phase === "armed"`（前一会话已成功调用 `onNextSessionRestoreBookmark` 并把返回的 `undoBookmark` 持久化到独立 guard DO，现又处于**新会话**，说明平台已完成下一次会话的恢复边界）：收敛为 `phase: "restored_paused"` 写回 guard DO，同时保持 `paused: true`；
      - `phase === "preparing"`（在调用 `onNextSessionRestoreBookmark` **之前**写入的占位记录，或登记结果未知的记录，**没有恢复已登记的证据**）：**绝不**推进为 `restored_paused`，而是保持 `phase: "preparing"` 并标记 `uncertain: true`、`paused: true` 写回 guard DO，继续 fail-closed 阻断所有副作用，避免 CLI 或同 `operationId` 幂等重试把一次中断在登记前的操作误判为“已恢复”；
    - 若启动收敛写回 guard DO 失败（例如 guard 临时不可达）→ 记录 `_startupNeedsConvergence = true` 与启动时观察到的 `operationId`，内存标记 `guardUnavailable = true`；后续 `pitr-status` 会对**同一笔启动时观察到的操作**重试收敛，**直到收敛写回成功后才返回 `phase: "restored_paused"` 与 `guardUnavailable: false`**（期间业务一直保持暂停）；
    - 若读取 guard DO 失败/超时 → 内存标记 `guardUnavailable = true`（fail-closed），尽力强制 `paused = true` 并清除 DO Alarm。
  - 只要 guard 记录存在**或** guard 读取不可达，以下所有副作用入口全部被阻断（抛带 `code` 的错误：guard 活跃时 `409 pitr_guard_active`，guard 不可达时 `503 pitr_guard_unavailable`）：工作流阶段执行（`runWorkflowStageStep` / `executeDueWorkflow`）、回赞（`tickReturnLikes` / `schedule` / `alarm`）、收信 magic link 登录（`processInboundEmail` / `authenticateLink`）、所有非只读 `/api/*`（`PATCH /api/settings`、`POST /api/email/send`、`POST /api/achievements/refresh`、`POST /api/auth-link`）、`/__admin/import`、`/__admin/verify`，以及 `resume`（`/__admin/resume` 返回 409；`pause` 仍允许）。
  - 调度层面同样受保护：`readWorkflowState` 在 guard 激活期间返回 `action: "wait"`（`timeoutMs` 60 秒，已有 `DailyWorkflow` 实例安静等待而不是报错或误报 `complete`）；`workflowWatchdogSnapshot` 返回 `ensureWorkflow: false`；`0 1 * * *` 每日创建实例的 cron 在创建前先调用 `pitrGuardActive()`，为真或查询失败时直接跳过创建；`5 * * * *` 看门狗通过 `workflowWatchdogSnapshot` 获得 `ensureWorkflow: false` 也不会创建/重启实例，并调用 `schedule()` 清除回赞闹钟。只读接口（`status`、`export`、`GET /api/*`、`pitr-status`、`pitr-bookmark`）仍可读取以便人工核对数据。

- **安全恢复时序（`PitCoordinator.performPlan`）**（在 `exclusive` 串行队列内执行）：
  1. 校验 `confirm: "RESTORE"` 与目标参数（`bookmark` 与 `timestamp` 二选一；`bookmark` 必须是非全零、非占位的合法字符串；`timestamp` 支持 ISO-8601 或毫秒时间戳并转为 `new Date(ms)` 传给 `getBookmarkForTime`）；支持可选的 `operationId`（8–64 位字母数字/下划线/连字符，缺省自动生成 UUID）。
  2. 幂等与冲突检查：若 guard 中已有**相同 `operationId`** 且 `phase === "restored_paused"`，直接返回 `alreadyApplied: true`（**不重新恢复、不重新 abort**）；若已有**不同 `operationId`** 的 guard 记录，新 `restore` 一律返回 `409`（处于 `preparing`/`armed` 时返回 `pitr_operation_in_progress`，已完成 `restored_paused` 时返回 `pitr_guard_active` 提示先 `pitr-clear-guard` 或用 `pitr-undo`）。同 `operationId` 处于 `preparing`（含重启后 `uncertain: true` 的未确认记录）的未完成重试会沿用 guard 中原始 `targetBookmark` / `preRestoreBookmark` 继续安全执行（不会返回 `alreadyApplied: true`，也不会被 CLI 当作成功）；同 `operationId` 处于 `armed` 且会话尚未重启时只补发 `abort` 而不重复登记恢复。
  3. 在写 guard 之前先解析目标 bookmark（timestamp 查询后端不支持 PITR、时间超出 30 天保留期或返回无效书签时**立即返回 400/501**，此时 guard 未激活，业务不被误锁）。
  4. **先写 guard DO（`phase: "preparing"`）**：包含 `operationId`、`mode`、`targetObjectId`（primary 十六进制 ID）、`requestedAt`、`targetBookmark`、尽力获取的 `preRestoreBookmark`。写失败则不进行后续步骤。
  5. 将 primary `meta.paused = true` 并 `deleteAlarm()`。
  6. 调用 `ctx.storage.onNextSessionRestoreBookmark(targetBookmark)` 取得返回的 `undoBookmark`：
     - 若后端抛“不支持 point-in-time recovery”（例如**本地 Miniflare/workerd 本地存储**）→ 自动清理刚写入的 guard 记录并返回 **HTTP 501 `pitr_unsupported`**（保持业务暂停，**不会把操作员锁死在 guard 中，也不会 abort**）；
     - 若发生其他未知错误 → 登记结果**不确定**（`_sessionRestoreRegistration = "uncertain"`），**保留 guard** 继续 fail-closed 保护并返回 503 `pitr_preparation_failed`（文案指引先等待/重启进入新会话再查 `pitr-status` 并按需重试，因为 `uncertain` 状态下原会话的同 `operationId` 重试也会被 `_sessionRestoreRegistration` 保护性拦截为 409）。
  7. 将 `{ undoBookmark, phase: "armed" }` 持久化到 guard DO（带有限重试）。若重试全部失败，**绝不调用 `ctx.abort()`**（避免在没有持久化 `undoBookmark` 的情况下主动重启），guard 保持激活并返回 503 `pitr_guard_persist_failed`。**注意：此时恢复已在存储层登记（只是 `undoBookmark` 尚未写入 guard），原会话绝不会静默撤销该登记。**
  8. 全部就绪后调用 `this.ctx.abort("PITR restore requested", { retryAlarm: false })`。这会立即终止当前 DO 会话（客户端会看到连接中断或 HTTP 5xx），下一次会话启动时平台执行 PITR 回滚，同时构造函数 `blockConcurrencyWhile` 读到独立 guard DO 中的记录，再次强制 `paused = true`、清闹钟并将 phase 推进到 `restored_paused`（`blockConcurrencyWhile` 保证在第一笔业务请求进入前完成）。
  - 撤销（`pitr-undo`）使用**同一协议**，目标书签取 guard 记录中的 `undoBookmark || preRestoreBookmark`；不带 guard 记录或两个书签均不可用时返回 `409 pitr_undo_unavailable`。
  - 解除保护（`pitr-clear-guard`）的安全限制（**防止删除保护后旧快照带着 `paused: false` 自动执行**）：
    - 若**当前会话**已经调用过 `onNextSessionRestoreBookmark`（成功，或结果未知尚未跨会话重启），`pitr-clear-guard` **一律拒绝并返回 `409 pitr_restore_pending_restart`**——因为平台会在下一次会话启动时把数据库回滚到旧快照（旧快照里可能是 `paused: false`），若此刻删掉独立 guard，下一会话启动时将没有 guard 拦住它重跑任务/发信。
    - 若 guard 记录处于 `armed`（已登记恢复但尚未完成跨会话启动收敛），同样拒绝清除并返回 `409 pitr_restore_pending_restart`。
    - 正确的处理方式是：若属于 **503 `pitr_guard_persist_failed`**（`onNextSessionRestoreBookmark` 已明确成功、仅 `armed` 未写入），可在当前会话用**相同 `operationId`** 重新执行原命令补齐 `armed` 持久化并触发 `abort()`；若属于 **503 `pitr_preparation_failed`（登记结果 `uncertain`）**，请等待或重启进入新 DO 会话后先用 `pitr-status` 查看状态再决定重试（`uncertain` 的原会话内重试会被 409 拦截）。新会话 `startup()` 会在任何业务请求进入前强制 `paused = true`、把 `armed` 收敛为 `restored_paused`（若此前卡在 `preparing` 则保持 `preparing` + `uncertain: true`，不会报成功）。平台 PITR 只在登记的“下一次会话”启动时应用一次，进入新会话后不会再遗留待执行的恢复，此时在任何业务仍处于 `paused: true` 的前提下执行 `pitr-clear-guard` 都是安全的。
    - 只有在允许清除的情况下，`pitr-clear-guard` 才会先确保 `meta.paused = true` 并清除闹钟，再删除 guard DO 记录，**业务仍保持 `paused = true`**（绝不自动恢复任务）；操作员核对恢复结果无误后再显式执行 `pnpm run cloudflare resume` 重新启用调度。

- **CLI 命令与重连确认**（通过 Access Service Token 鉴权）：
  ```bash
  # 只读检查（生产验收只用这两条只读命令）：
  pnpm run cloudflare pitr-bookmark
  pnpm run cloudflare pitr-status

  # 【必做前置步骤】手动导出一份完整业务备份到本地（CLI 不会自动备份，不会替你生成导出文件）：
  # 注意：该导出包含业务历史数据，保存在已被 .gitignore 忽略的 backups/ 目录（权限 0600）。
  pnpm run cloudflare backup "backups/workers-pre-pitr-$(date -u +%Y%m%dT%H%M%SZ).json"

  # 执行恢复（生产真实恢复属破坏性原地覆盖操作，需人工明确决策；必须先完成上面的手动 backup）：
  pnpm run cloudflare pitr-restore <bookmark> [--operation-id <id>]
  pnpm run cloudflare pitr-restore --timestamp "2026-12-29T01:00:00Z"
  # 位置参数带 'T' ISO 时间或纯长数字毫秒会自动识别为 timestamp；也可用 --bookmark / --timestamp 显式指定

  # 撤销最近一次恢复（回到撤销前记录的书签）：
  pnpm run cloudflare pitr-undo [--operation-id <id>]

  # 核对无误后解除保护（仍保持 paused），确认后再手动 resume：
  pnpm run cloudflare pitr-clear-guard
  pnpm run cloudflare resume
  ```
  - CLI 会为每次 `pitr-restore` / `pitr-undo` 生成 `operationId` 并发送 `confirm: "RESTORE"`。若请求返回明确的 JSON 4xx 或带结构化 `code` 的 5xx（如 `pitr_guard_active` 409、`pitr_unsupported` 501、`pitr_guard_persist_failed` 503），CLI **立即报错退出**，不会重试或误报成功。
  - 参数在本地严格校验后才发请求：`pitr-restore` 要求位置参数与 `--bookmark` / `--timestamp` **合计恰好 1 个目标**（多传、混传、重复 flag 或未知 flag 直接在本地报错退出，发送 0 个 HTTP 请求）；`pitr-undo` **拒绝任何位置目标参数以及 `--bookmark` / `--timestamp`**。
  - 若请求因 `ctx.abort()` 导致连接重置、网络错误、读取 5xx 响应体中途断开，或返回非 JSON 的 5xx 页面（DO 重启期间的正常表现），CLI 会打印提示并在有界次数内轮询 `pitr/status`（默认 30 次 × 2 秒，可用 `--poll-attempts` / `--poll-interval-ms` 或 `PITR_POLL_ATTEMPTS` / `PITR_POLL_INTERVAL_MS` 调整），**仅当 `guardUnavailable !== true`（启动收敛已成功写回 guard）、`operationId` 匹配、`phase === "restored_paused"`、`paused === true` 且 `record.mode` 与本次命令（restore/undo）一致时**才输出 `confirmed: true` 并退出码 0；`phase` 停留在 `preparing`（例如 `uncertain: true`）永远不会满足确认条件。超时未达成则退出码非 0 并提示人工检查 `pitr-status`，绝不把连接中断本身当作恢复成功。明确拒绝（4xx 或带结构化 `code` 的 5xx）与响应体超过大小上限（错误响应 `64 KiB`、普通成功响应 `256 KiB`、业务导出 `2 MiB`）会**立即报错退出、不进入轮询**。
  - **本地开发限制**：本地 workerd/Miniflare 的 SQLite 后端不实现 PITR journal，因此本地调用 `pitr-bookmark` 返回 501 `pitr_unsupported`，调用 `pitr-restore` 返回 501 且自动清理 guard 保持暂停。**日常生产巡检只用只读命令（`pitr-status`、`pitr-bookmark`、`status`），严禁随意在生产 `"primary"` 上测试性触发 `pitr-restore`**（恢复是真实的数据回滚，只应在确有回滚需求时按上面完整流程执行）。

## 部署与发布流程

生产 `main` 分支已开启 **Cloudflare Workers Builds Git 自动构建**（可在 Dashboard `Workers & Pages > rngdle-automation > Settings > Build` 查看；本地有权限时也可用 `pnpm exec cf builds workers get <script_tag>` 核对，`script_tag` 是 Worker 标签而非 Worker 名称）：
- 构建分支 `main`、`auto_build_enabled: true`、`previews_enabled: false`（PR 预览不自动部署）。
- 构建命令 `pnpm run ci:build`（依次执行单元测试 `node --test test/*.test.js`、`astro check`、`astro build`、隔离预览集成测试 `test/integration/preview-isolation.test.js`），部署命令 `pnpm run deploy`（重新执行 `cf build` + 构建产物一致性校验 + `cf deploy --prebuilt`）。
- Node.js 与 pnpm 版本分别读取仓库的 `.node-version` 与 `package.json` 的 `packageManager`（`mise.toml` 开启了 `idiomatic_version_file_enable_tools`，保持三者一致）。
- 若云端构建环境存在 `.dev.vars`（正常不会存在），`scripts/deploy.mjs` 的 `verifyBuildOutput` 会拦截 `runtimeVars` 之外的任何普通变量混入构建产物。

**日常发布方式（推荐）**：
1. 通过 PR 合并到 `main`（遵循独立 Astra 审查 + APPROVE 后合并流程）。
2. **合并后不要立即在本地再手动跑 `pnpm run deploy`**：Workers Builds 通常会在合并后约 1 分钟内完成云端构建并部署。若同时本地手动部署和云端自动部署，约一分钟内会产生两次版本上传与新旧 isolate 短暂并存。
3. 用以下只读命令确认云端自动部署已完成（核对最新 deployment 的 `created_on` 晚于合并时间、`versions list` 中最新版本的 `id` 已稳定生效）：
   ```sh
   pnpm exec cf workers deployments list
   pnpm exec cf workers versions list
   ```

### 手动部署与构建产物校验（`scripts/deploy.mjs`）

`pnpm run deploy` / `mise run deploy` 先执行 `pnpm exec cf build`，以生产模式（`mode: "production", isPreview: false`）评估 `cloudflare.config.ts` 并与 `.cloudflare/output/v1/workers/default/worker.config.json` 深比较（`env` 全量键与值、`text` 变量必须严格等于 `runtimeVars`、三个必填 Secret 严格等于 `{ type: "secret" }` 且不允许其他名字使用 `{ type: "secret" }` 或任何 `secret_text` 混入、`EMAIL`/`AUTOMATION`/`DAILY_WORKFLOW`/`AI`/`ASSETS` 资源绑定属性（含 `DAILY_WORKFLOW` 的 `name: rngdle-daily`、`exportName: DailyWorkflow` 与自引用 `worker`）、`domains`、两条 Cron `triggers`（`5 * * * *` 与 `0 1 * * *`）、`compatibilityDate`/`compatibilityFlags`、`limits`、`observability`、DO `Automation` 与 Workflow `DailyWorkflow` `exports`），并拒绝 `unsafe`、顶层 `secrets` 和任何 `ACCESS_LOCAL_*`，确认无本地变量或密钥值混入后再用 `cf deploy --prebuilt` 部署刚生成的 Build Output。本地手动部署仅用于紧急热修、首次部署或无 Workers Builds 的环境；对**已接入 Workers Builds 的本仓库**，手动推送代码到 `main` 后云端仍会按 Git 提交自动部署，手动部署非 `main` 代码会被随后的自动构建覆盖。

**全新 Worker（首次部署，远端尚不存在）**：由于 `cf` 对不存在的 Worker 无法使用 `inherit` 占位，必须显式传 `--secrets-file`（支持扁平 JSON `{"RNGDLE_EMAIL":"...","MAIL_FROM":"...","MAIL_TO":"..."}` 或无歧义的简单 `KEY=value` dotenv 格式，文件名建议放 `data/` 或 `backups/` 下并保持 `0600` 权限）。脚本在调用 `cf` 前会严格校验：只接受 `RNGDLE_EMAIL`、`MAIL_FROM`、`MAIL_TO`、`INBOUND_AUTH_TO`、`INBOUND_AUTH_FROM`、`BOT_GATEWAY_SIGNING_SECRET`、`BOT_GATEWAY_API_TOKEN` 的非空字符串值。dotenv 只接受 `KEY=值`、单引号或双引号包裹的纯邮箱字符（拒绝 `KEY: value` 冒号语法、`$` 变量展开、`#` 行内注释截断等易产生解析分歧的写法）。校验通过后脚本会把解析出的确定键值写入权限 `0600` 的**临时 JSON 快照**再传给 `cf deploy --secrets-file`（`cf` 解析 JSON 不读取 shell `process.env`，因此终端里已 export 的同名环境变量绝不会覆盖你文件里的收件人地址；子进程退出后脚本无论成败都会删除该快照）：
```sh
# 首次部署示例（secrets-first-deploy.json 权限设为 0600，切勿提交）：
chmod 600 data/secrets-first-deploy.json
pnpm run deploy -- --secrets-file data/secrets-first-deploy.json
```
已存在的 Worker 正常部署不需要 `--secrets-file`；若线上某个必填 Secret 曾被删除，也可临时用 `--secrets-file` 补设。`--secrets-file` 可与 `--dry-run` 同时使用。修改 `runtimeVars` 的值后无需改动部署脚本；新增或删除变量键时同步更新 `runtimeVars` 即可。

### 部署后运维核对清单（只读优先）

部署前建议保留一份业务备份以便比对原始 `meta.paused`：
```bash
pnpm run cloudflare backup backups/pre-deploy-$(date -u +%Y%m%dT%H%M%SZ).json
```

部署完成后做只读检查：
```bash
pnpm run cloudflare status        # 确认 authenticated / paused / latestStatus 符合预期
pnpm run cloudflare pitr-status   # 确认 guardActive: false 且 guardUnavailable: false
pnpm run cloudflare pitr-bookmark # 生产应返回非零真实书签（本地则预期 501）
```

**特别注意 PITR 启动守卫与 `paused` 的交互**：`"primary"` 构造函数在 `blockConcurrencyWhile` 中执行 `pit.startup()` 时，如果恰逢部署切换、guard DO 冷启动或短暂跨实例读取失败，`startup()` 会 fail-closed 调用兜底保护把 `meta.paused = true` **持久化进数据库**（同时尽力删除回赞 Alarm）。稍后 guard DO 恢复可读后，`pitr-status` 会恢复为 `guardActive: false, guardUnavailable: false`，**但被写入的 `meta.paused = true` 不会自动还原**，可能导致后续定时任务停在暂停状态。因此部署后若发现 `status.paused` 从部署前的 `false` 变成了 `true`，且 `pitr-status` 已确认无活跃 guard、无 guard 故障，执行 `pnpm run cloudflare resume` 恢复原运行状态即可（`resume` 会同时校准回赞闹钟并唤醒当日 Workflow）。

## 配置与安全

项目仅支持 Cloudflare Workers。仓库已迁移到 Cloudflare 官方 `cf` CLI 与声明式配置 `cloudflare.config.ts`（配合 `@cloudflare/vite-plugin` 生成标准 Build Output），不再依赖 `wrangler`，并遵循 Cloudflare 官方配置最佳实践：

- **普通变量与域名单一事实来源**。6 个固定部署参数留在 `cloudflare.config.ts` 的 `runtimeVars`（`CONTROL_PUBLIC_URL`、`ACCESS_AUD`、`ACCESS_ADMIN_AUD`、`LLM_MODEL`、`LLM_MAX_ATTEMPTS`、`AI_GATEWAY_ID`）。构建环境提供 `BOT_GATEWAY_URL` 时将它加入 `runtimeVars`。这些变量连同 `domains`（`rngdle.moeblue.top`）、`workersDev: false`、`previewUrls: false` 以及 `send_email`（含 `allowedSenderAddresses`）、Cron `triggers`、Durable Object 绑定与声明式 `exports`、`observability`、`limits` 全部声明在代码中并随部署同步。不使用 `keep_vars` 或 `unsafe` 元数据，下次 `cf deploy` 会把已从 `runtimeVars` 移除的旧 `plain_text` 变量从线上 Worker 删除。
- **10 个运行参数存 DO 并支持 Control 实时修改**：`POEM_ENABLED`、`POEM_RETRY_MINUTES`、`LLM_THINKING`、`LLM_MAX_TOKENS`、`RETRY_MINUTES`、`EMAIL_RETRY_MINUTES`、`RETURN_LIKES_ENABLED`、`RETURN_LIKES_POLL_MINUTES`、`RETURN_LIKES_MAX_PER_DAY`、`RETURN_LIKES_LOOKBACK_DAYS` 不再作为 Worker `plain_text` 绑定存在，其值通过 Control 的 `Settings` 页面读写，保存在 Durable Object SQLite 的 `settings_overrides` 键中（接口为 `GET /api/settings` 与 `PATCH /api/settings`，受 Access 登录会话保护，写请求额外校验 Origin 与 CSRF Token）。优先级为 **DO `settings_overrides` 覆盖值 > `env` 变量（如本地 `.dev.vars`）> `src/config.js` 内置默认值**；DO 覆盖在每次正常部署后保持不变。保存时服务端会先完整校验（未知字段含传 `null` 的未知键一律 400、越界值、错误类型整批拒绝）再落库，并在同一事务中协调当前 UTC 日期的未完成任务阶段/重试时间后重算回赞 Alarm 并向当日 `DailyWorkflow` 实例发送 `wake` 唤醒事件（工作流重试时间通过 `readWorkflowState` 的 `timeoutMs` 反馈给 Workflow，不再写入 DO Alarm）：当天关闭诗歌会把尚未进入邮件阶段的 `poem_pending` 推进到 `email_pending` 并保证截止时间不跨 UTC 午夜；已进入 `email_pending` 的当天任务不会因重新开启诗歌而退回模型生成阶段（避免模型失败阻塞邮件投递，开关对后续阶段/次日生效）。在 Settings 页将某字段重置（传 `null`）即可删除该项覆盖。Settings 落库与当天状态协调在同一个 `transactionSync` 中完成，保存操作不进入外部副作用串行队列；已进入 `delivery_unknown` 的日期不会被 Settings 协调改回自动重发。
- **Secrets 用 `bindings.secret()` 声明、值不入库**：三个必填 Secret `RNGDLE_EMAIL`、`MAIL_FROM`、`MAIL_TO` 在 `cloudflare.config.ts` 中以 `bindings.secret()` 声明，构建产物 `worker.config.json` 中对应为 `{"type": "secret"}` 占位（不包含任何值）。`cf deploy` 会把它们转成 `secrets.required`：对**已存在**的 Worker，未通过 `--secrets-file` 提供的必填 Secret 自动写成 `{ type: "inherit" }` 继承线上当前值（因此正常 `pnpm run deploy` 不会覆盖或删除任何线上 Secret）；可选的 `INBOUND_AUTH_TO` / `INBOUND_AUTH_FROM` 不在 `secret()` 声明中，但 `cf deploy` 默认 `keepSecrets: true` 会保留它们（也可用 `cf workers secrets update <NAME> --worker rngdle-automation` 或 `mise run cloudflare secrets` 单独管理）。**绝不使用 `keep_vars` 或 `unsafe`**。
- **本地开发隔离**：本地开发将 `.dev.vars.example` 复制为 `.dev.vars`（不提交）。`cloudflare.config.ts` 只在 `!isPreview && mode === "development" && NODE_ENV !== "production"`（即 `astro dev`）时把 `.dev.vars` 合并为本地 `text` 绑定，方便用本地 URL 或开关调试（因此**绝不能用 `.dev.vars` 跑 `cf build` 或 `cf deploy`**）；`astro build`、`cf build`、`cf deploy` 和预览都使用 `runtimeVars` 的入库值与 `bindings.secret()` 占位，不会把本地 `.dev.vars` 烧进部署产物。`astro.config.mjs` 的 `remoteBindings` 也只在 `astro dev` 开启：构建预渲染、preview 测试与 `cf build` 完全不连接远端 Workers AI、不要求 Cloudflare 凭证。仓库根目录遗留的 `.env` 不参与 Worker 绑定加载。
- **隔离 preview（`pnpm run preview`）**：`pnpm run preview`（`scripts/preview-isolated.mjs`）不再是默认 `astro preview`，而是先把已构建的 `.cloudflare/output` 复制到 `/tmp/rngdle-preview-isolated-*` 临时目录（需先运行过 `pnpm run build` 或 `pnpm run deploy`），在副本的 `worker.config.json` 中删除 `{ type: "secret" }` 占位并改写 Worker 名称与 `AUTOMATION` 自引用 DO 绑定、`DAILY_WORKFLOW` 自引用 Workflow 绑定（`worker` 字段）到 `rngdle-isolated-preview`（独立临时 SQLite 状态目录与本 Worker 内的本地 Workflow 实例，**绝不读写生产 `primary` DO 或生产 Workflow 实例**），移除远端 `AI` 绑定并设置 `remoteBindings: false`、`envDir: false`（不读取任何 `.env`）。本地 Secret 只允许来自显式白名单的 `.dev.vars` 键（`RNGDLE_EMAIL`/`MAIL_FROM`/`MAIL_TO`/`INBOUND_AUTH_*`/`POEM_ENABLED`/`RETURN_LIKES_ENABLED`），缺失时使用 `@example.invalid` 占位并默认关闭诗歌与回赞；`process.env` 中的密钥和 `.env` 永不注入。手动预览仅监听 IPv6 回环 `http://[::1]:<PORT>`（默认 `4321`，可用 `PORT` 覆盖），开启仅回环生效的本地开发会话便利模式；进程退出（含 Vite 自身的 SIGTERM/stdin 退出路径）时通过同步 `exit` 钩子删除整个临时目录。E2E 仍使用 `scripts/preview-test.mjs`（端口 `4322`，每次生成一次性 RS256 密钥对、注入合成 fixture 配置并要求真实 JWT）。
- **声明式 Durable Object `exports` 单向说明**：按 Cloudflare 官方规则，从 `migrations` 迁到 `exports` 不迁移也不删除已有数据（现有 SQLite namespace 原样保留），但首次用 `exports` 部署后，后续部署就不能再退回旧式 `migrations` 配置。
- **入站 Email Routing 规则留在控制台管理**：`INBOUND_AUTH_TO` 按可选 Secret 管理，不写入公开的 `cloudflare.config.ts`（不使用 `triggers.email` 声明地址），既避免把私人收信地址提交进公开仓库，也避免声明式规则协调（reconcile）在删除/接管冲突时中断部署。对应收件地址到本 Worker 的 `Send to a Worker` 规则请在 Cloudflare `Email Service > Email Routing` 中维护。
- **结构化对象日志**：`src/logger.js` 对脱敏后的 `{ timestamp, level, message, fields }` 对象直接调用对应的 `console.log` / `console.warn` / `console.error`（不拼接原始 Error 堆栈，避免未脱敏细节外泄），便于 Workers Logs 索引字段；DO SQLite 的 `logs` 表和 Control `Logs` 页结构完全不变。因此本地开发/预览的终端 stdout 会显示 Node 风格的对象格式而非逐行 JSON。
| 变量 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `CONTROL_PUBLIC_URL` | var | `https://rngdle.moeblue.top` | 控制台公网地址（必填，留在 `cloudflare.config.ts` 的 `runtimeVars`） |
| `ACCESS_AUD` | var | `3354a821…0a75b`（完整值见 `cloudflare.config.ts`） | 浏览器控制台 Cloudflare Access 应用的 AUD 标签（留在 `runtimeVars`） |
| `ACCESS_ADMIN_AUD` | var | `549ba10c…1a9b`（完整值见 `cloudflare.config.ts`） | `/__admin` Service Token Access 应用的 AUD 标签（留在 `runtimeVars`） |
| `LLM_MODEL` | var | `@cf/deepseek-ai/deepseek-v4.1-flash-1214` | Workers AI 模型 ID（留在 `runtimeVars`，必须以 `@cf/` 开头） |
| `LLM_MAX_ATTEMPTS` | var | `3` | 每次阶段内生成+审稿轮数上限（1–5，留在 `runtimeVars`） |
| `AI_GATEWAY_ID` | var | `rngdle-automation` | Workers AI 经由此 AI Gateway 路由（`gateway: { id, skipCache: true }`），留在 `runtimeVars` |
| `RNGDLE_EMAIL` | `bindings.secret()` | 必填 | RNGdle 账号邮箱 |
| `MAIL_FROM` | `bindings.secret()` | 必填 | Cloudflare Email Sending 已 onboard 域名下的发件地址 |
| `MAIL_TO` | `bindings.secret()` | 必填 | 结果邮件收件人，可用逗号分隔多个地址 |
| `INBOUND_AUTH_TO`、`INBOUND_AUTH_FROM` | Secret | 可选 | Cloudflare Email Routing 自动接收转发 magic-link 的收/发件白名单地址（`FROM` 默认为 `RNGDLE_EMAIL`） |
| `BOT_GATEWAY_URL` | 构建环境变量 → var | 可选 | Bot Gateway 的 HTTPS 源站，例如 `https://bot.example.com` |
| `BOT_GATEWAY_SIGNING_SECRET`、`BOT_GATEWAY_API_TOKEN` | Secret | 可选 | Bot Gateway 签发的入站签名密钥和出站令牌 |
| `RETRY_MINUTES`、`EMAIL_RETRY_MINUTES` | DO（Settings 页） | `10` / `1`（分钟） | RNGdle / 邮件重试间隔（范围 1–180 / 1–60 分钟） |
| `POEM_ENABLED`、`POEM_RETRY_MINUTES` | DO（Settings 页） | `true` / `10`（分钟） | 诗歌开关与重试间隔（重试范围 5–180 分钟） |
| `LLM_THINKING`、`LLM_MAX_TOKENS` | DO（Settings 页） | `max` / `16384` | 推理档位（`none`/`low`/`high`/`max`）与单次最大输出 token（2048–16384） |
| `RETURN_LIKES_ENABLED`、`RETURN_LIKES_POLL_MINUTES`、`RETURN_LIKES_MAX_PER_DAY`、`RETURN_LIKES_LOOKBACK_DAYS` | DO（Settings 页） | `true` / `60` / `10` / `7` | 回赞开关、轮询分钟（10–1440）、每日上限（1–30）、回看天数（1–30） |

邮件使用 `cloudflare.config.ts` 中名为 `EMAIL` 的 `send-email` 绑定。任意收件人发送需要 Workers Paid 套餐，并先在 Cloudflare `Email Service > Email Sending` 中 onboard 发信域名。当前部署使用 `notify.moeblue.top`，发件地址为 `rngdle-automation@notify.moeblue.top`；Cloudflare 会自动配置发信所需的 SPF、DKIM、DMARC 和 `cf-bounce` 退信记录。也可使用 `cf` 的邮件命令（`mise run cf email-sending ...`）管理发信域名。

作诗使用 `cloudflare.config.ts` 中名为 `AI` 的 Workers AI 绑定（`bindings.ai()`），直接以 Worker 身份调用 Cloudflare 托管模型，不走外部 OpenAI 兼容 HTTP 接口，因此不需要 `LLM_API_KEY` 或 `LLM_ENDPOINT`（这两类旧环境变量即使存在也会被忽略，不会进入运行配置）。模型通过流式调用（只拼接 `delta.content` 正文、忽略推理 token）并设置 **120 秒请求超时**，避免高推理档位（`max`）长思考撞 60 秒网关无响应超时。本地开发默认 `.dev.vars` 中 `POEM_ENABLED=false`；若本地开启 `POEM_ENABLED=true`，`astro dev` 会通过 `dev: { remote: true }` 调用远端 Workers AI 进行推理（受本机 `cf auth login` 凭证与账号配额约束），而构建产物和预览测试不会携带本地变量。模型输出强制使用 `json_schema`（`strict: true`），并继续使用本地词块/变体匹配与独立上下文审稿双重校验。

本地使用 `mise run cloudflare init <url>` 从 `.dev.vars` 和本地默认值生成 `data/cloudflare-config.json`、`data/cloudflare-secrets.json` 以及记录 origin 的 `data/cloudflare-admin.json`；`mise run cloudflare secrets` 不传参数时读取默认的 `data/cloudflare-config.json` 并合并本地 `.dev.vars` 敏感字段（`RNGDLE_EMAIL`、`MAIL_FROM`、`MAIL_TO`、`INBOUND_AUTH_TO`、`INBOUND_AUTH_FROM`）；**显式传入配置或备份文件（如 `mise run cloudflare secrets backups/workers.json`）时严格以该文件内容为准，绝不使用本地 `.dev.vars` 覆盖收件人/发件人邮箱**（如确需合并本地覆盖，须显式传 `--merge-local-vars`）。随后通过 `cf workers secrets bulk-edit` 只上传其中的 Secret（普通变量和未包含的其他 Secret 保持不变）。日常修改单个 Secret 推荐直接用 `cf workers secrets update <NAME> --worker rngdle-automation`；修改 6 个部署变量请编辑 `cloudflare.config.ts` 后重新部署，其余 10 个运行参数直接在 Control `Settings` 页面修改。

### Bot 私聊日报

1. 在 [Bot Gateway](https://github.com/Insouciant21/bot-gateway/blob/main/docs/protocol-v1.md) 创建 `rngdle` Worker，回调地址填写 `https://<控制台域名>/api/bot/gateway`。为该路径单独配置 Cloudflare Access Bypass。该入口仅接收通过 Protocol v1 HMAC 验签的 POST。
2. 在 Workers Builds 设置 `BOT_GATEWAY_URL`，本地手动构建时从 shell 提供同名变量。将网关提供的 `signingSecret` 和 `apiToken` 分别存为生产 Worker 的 `BOT_GATEWAY_SIGNING_SECRET` 和 `BOT_GATEWAY_API_TOKEN`。三项齐备后显示绑定入口。
3. 在网关点「探测 / 同步」以加载指令。为选中的 Bot 配置 Grant，使用 `commands` 模式、`/rngdle` 前缀、仅允许 `c2c`，并开启 `allowProactive`、将 `c2c` 加入 `proactiveScenes`。QQ 投递同时受好友关系与用户接收设置约束。
4. 在 Control → Settings → Bot notifications 生成一次性绑定码，私聊 Bot 发送 `/rngdle bind <绑定码>`。绑定码 10 分钟内有效，最多可绑定 20 个私聊。需要取消时，发 `/rngdle unbind` 或在 Settings 中解除绑定。

每个私聊从绑定后的下一次 roll 开始接收当前 RNGdle 账号的日报。roll、可选诗歌与成就快照检查落库后即检查推送，邮件发送成功与否独立处理。QQ 发送原生 Markdown（含稀有度、EP、诗歌引用、前 5 枚徽章及汇总、写诗/成就进度；若平台因 Markdown 语法或策略明确拒收则自动换幂等键降级纯文本发送一次），Telegram 发送 HTML 富文本（含可折叠完整徽章明细与 RNGdle/成就墙链接）。每小时第 5 分钟的看门狗补查当日结果，只有网关明确返回尚未发送、可重试时才按原幂等键重试。订阅和发送记录存于独立的 `bot-notifications` DO 实例，主实例 PITR 不会回滚这些记录。暂停自动化或 PITR 保护生效期间跳过推送。

### Observability、AI Gateway 与失败告警 Monitor

- **Workers Observability**：`cloudflare.config.ts` 声明 `observability: { enabled: true, issues: { enabled: true }, logs: { enabled: true, headSamplingRate: 1, invocationLogs: true, persist: true } }`（不开 traces，避免额外采样成本）。部署脚本会拒绝采样率、`invocationLogs` 或 `issues` 被改动的构建产物。工作流失败会输出带 `fields.event`、`fields.retryable`、`fields.stage`、`fields.consecutiveFailures` 的结构化 JSON 日志：
  - `workflow_stage_failed`（`retryable: true`）：可自动重试的阶段失败（roll / poem / 明确被拒的 email 发送）。
  - `workflow_auth_required`（`retryable: false`）：会话失效，走既有登录失效通知邮件。
  - `workflow_delivery_unknown`（`retryable: false`）：投递结果不确定，停止自动重发，需人工核对。
- **AI Gateway**：网关在 Cloudflare 账户中预先创建一次（名称 `rngdle-automation`）。建议在 Dashboard `AI > AI Gateway` 创建并开启 `Authenticated Gateway`（开启后不可关闭）、关闭缓存（或将缓存 TTL 设为 0）、关闭请求内容日志（`Collect Logs` 关闭以避免记录完整提示词/模型输出），Workers AI 计费保持默认后付费（`workers_ai_billing_mode: "postpaid"`）。当前生产已按此配置创建（`authentication: true`、`cache_ttl: 0`、`collect_logs: false`、`workers_ai_billing_mode: postpaid`）。如需重建或在新账户核对，可用 `cf` 执行：

  ```sh
  pnpm exec cf ai-gateway gateways create --body '{"id":"rngdle-automation","cache_ttl":0,"collect_logs":false,"rate_limiting":{"enabled":false},"authentication":true,"workers_ai_billing_mode":"postpaid"}'
  ```

  Worker 通过 `env.AI.run(model, input, { signal, tags, gateway: { id: config.llm.gatewayId, skipCache: true } })` 调用：绑定调用在同一 Cloudflare 账户内已预认证，**不需要**额外配置 `cf-aig-authorization` 或 Gateway Token。`skipCache: true` 与 `cache_ttl: 0` 双保险关闭缓存。

- **Threshold Monitor（当前生产已配置并启用，名称为 `RNGdle workflow stage failing`）**：`workflow_stage_failed` 告警使用账户级自定义分析阈值 Monitor（`alert_type: "custom_analytics"`，数据源 `sql_api`，15 分钟窗口内计数 > 0 触发，10 分钟检查一次），通知渠道为账户已验证的目的地邮箱。邮箱地址属于私人信息，**不要写入仓库**；从账户通知目的地读取或用占位符 `<ALERT_EMAIL>` 代入：

  ```sh
  # 1. 查询账户已启用且可用的邮件通知目的地（取 mechanisms.email[].id，即邮箱地址字符串，勿提交到仓库）
  pnpm exec cf alerting destinations eligible get

  # 2. 创建 Monitor（将 <ACCOUNT_ID> 与 <ALERT_EMAIL> 替换为实际值；后者切勿提交到仓库）
  pnpm exec cf alerting policies create --body '{
    "name": "RNGdle workflow stage failing",
    "description": "Triggers when rngdle-automation logs a retryable workflow_stage_failed event in a 15-minute window.",
    "enabled": true,
    "alert_type": "custom_analytics",
    "filters": {
      "source": ["sql_api"],
      "selectors": ["SELECT COUNT(*) AS value FROM logs.workersLogs WHERE accountTag = '\''<ACCOUNT_ID>'\'' AND scriptName = '\''rngdle-automation'\'' AND timestamp >= NOW() - INTERVAL '\''15'\'' MINUTE AND attributes['\''fields.event'\''] = '\''workflow_stage_failed'\''"],
      "alert_trigger_preferences": ["threshold"],
      "alert_trigger_preferences_operator": [">"],
      "alert_trigger_preferences_value": ["0"],
      "alert_trigger_preferences_short_window": ["15m"],
      "execution_interval": ["10m"]
    },
    "mechanisms": { "email": [{ "id": "<ALERT_EMAIL>" }] }
  }'
  ```

  创建后用 `pnpm exec cf alerting policies list` 核对 `filters.selectors` 是否被服务端原样保存；若平台不支持该 SQL 编码，可在 Dashboard `Observability > Alerts > Monitors` 以相同 SQL 条件一次性创建 Threshold Monitor。代码侧去重邮件兜底不依赖 Monitor 是否已配置，始终生效。

生产 `CONTROL_PUBLIC_URL`、`ACCESS_AUD` 与 `ACCESS_ADMIN_AUD` 由 `cloudflare.config.ts` 的 `runtimeVars` 提供。修改允许登录的邮箱或登录方式请在 Cloudflare Zero Trust `Access controls > Applications` 中编辑对应 App 的复用策略；撤销管理 CLI 权限请在 Zero Trust `Access settings > Service tokens` 中轮换或删除 Service Token（并更新本地 `0600` 文件）。`cf` 命令认证请先运行 `pnpm exec cf auth login`（或在 CI 中设置 `CLOUDFLARE_API_TOKEN`）。

技术依据：[Astro Cloudflare 适配器](https://docs.astro.build/en/guides/integrations-guide/cloudflare/)、[Cloudflare Workflows](https://developers.cloudflare.com/workflows/)、[Workflows `WorkflowEntrypoint` API](https://developers.cloudflare.com/workflows/build/workers-api/)、[Durable Object Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)、[Cloudflare Email Sending Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)、[Workers AI Bindings](https://developers.cloudflare.com/workers-ai/configuration/bindings/)。
