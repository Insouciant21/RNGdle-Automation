# RNGdle Automation

Astro 控制台与 Cloudflare Workers 每日自动化服务。每天在 UTC `01:00` 执行 RNGdle roll，可选生成并提交诗歌，再通过 Cloudflare Email Service 发送结果邮件。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Insouciant21/RNGdle-Automation)

![RNGdle Control](docs/control-page.png)

## 功能

- Astro SSR 控制台：Overview、Logs、Authentication，通过 Secret 配置密码登录
- 同源 `/api/*` 与邮件预览接口，实际邮件与预览使用同一模板
- 邮件通过 Workers 原生 `send_email` 绑定发送，无需 SMTP 主机或应用密码
- SQLite Durable Object 关系表持久化 Cookie、45 天每日状态、Session、登录限流、静态脚本元数据缓存与最近 2,000 条日志（首次启动自动从旧版 KV 键平滑迁移）
- Durable Object Alarm 调度 `roll → poem → email`，配合每小时 Cron Trigger 看门狗兜底；每个阶段独立持久化和重试
- 写操作与 Alarm 串行执行，对象重启后从已完成阶段恢复
- 登录失效时暂停任务并提示重新认证，支持控制台手动提交 magic link 或通过 Cloudflare Email Routing（Outlook 规则转发）自动解析续期（仅在当前会话确实失效时才消费链接，避免抢占本人浏览器登录）
- 结构化 JSON 日志输出至 Workers Observability，并在登录入口配置边缘 Rate Limiting 绑定（`LOGIN_RATE_LIMITER`）
- 可选回赞：轮询新的 `heart_received` 通知，为对方最近 7 天内的 roll 回点一次心；首启建立基线，默认关闭
- 保留可选 DeepSeek / OpenAI 兼容 LLM 作诗，生成后先做词块与质量校验再提交

## 本地开发

使用 [mise](https://mise.jdx.dev/getting-started.html) 管理本地 Node.js 和 pnpm，并提供开发、测试、构建及部署任务。Node.js 版本读取 `.node-version`，pnpm 版本读取 `package.json` 的 `packageManager`，本地无需启用 Corepack。

```bash
mise trust
mise install
mise run install
mise run test
mise run build
```

`mise tasks` 可查看所有命令；`mise run test:e2e` 运行浏览器测试，`mise run check` 同时运行单元和浏览器测试。开发、测试、构建及部署任务会先安装锁文件中的依赖。

浏览器测试使用独立 workerd 与临时 SQLite 存储，不访问真实邮件收件人、LLM 或 RNGdle 账号。若未安装 Chromium，先运行 `mise run browsers:install`。

浏览器测试还需要 Chromium 的系统运行库；Debian/Ubuntu 可用 `mise run browsers:install --with-deps` 一并安装。

如需本地连接真实服务，将 `.dev.vars.example` 复制为 `.dev.vars` 并填写账号及值，然后运行 `mise run dev`。本地也使用 workerd 与 Durable Object；`send_email` 绑定默认只把邮件写入本地模拟文件，不会真正投递。`.dev.vars`、`data/`、`backups/` 均已被忽略。

## 运行行为

- 每日任务固定在 UTC `01:00`（北京时间 `09:00`）执行，任务日期按 UTC 计算
- RNGdle 失败默认 30 分钟重试（生产覆盖为 10 分钟），诗歌 10 分钟，邮件 1 分钟
- 邮件发件人名称固定为 `RNGdle Today`，标题前缀固定为 `[RNGdle]`
- 已完成日期直接跳过；已有 roll 或诗歌会复用，不重复生成或提交
- 回赞默认每 60 分钟检查一次，每天最多 10 次；同一用户的多个通知只回赞一次，已有自己的心或 roll 过旧时跳过
- 邮件绑定、重试、回赞和 LLM 配置来自独立的 Workers 变量/Secret，修改后重新部署生效
- Control Session 使用 Secure、HttpOnly Cookie，写操作要求同源和 CSRF Token
- 邮件服务接受请求后、状态保存前中断仍可能导致重复投递，系统不承诺严格一次发送

## 管理与备份

管理工具通过 `/__admin/*` 和独立 Bearer Token 访问。Token 保存在被忽略的 `data/cloudflare-admin.json`，可用 `ADMIN_CREDENTIALS` 指定其他路径，`ADMIN_ORIGIN` 临时覆盖目标地址。旧版 `/__migration/*`、`MIGRATION_TOKEN`、`MIGRATION_CREDENTIALS` 和 `MIGRATION_ORIGIN` 仍作为兼容回退保留。

```bash
mise run cloudflare status
mise run cloudflare pause
mise run cloudflare resume
mise run cloudflare backup backups/workers.json
```

备份包含配置、Cookie、每日状态和回赞去重记录。恢复时先向空 Worker 导入，再验证并启用调度；登录密码沿用目标 Worker 的 `CONTROL_PASSWORD` Secret。旧版备份仍可导入，其中的 Control 密码哈希不会恢复。

## 配置与安全

项目仅支持 Cloudflare Workers。配置示例 `.dev.vars.example` 只列必填项与常用功能开关；重试、回赞和 LLM 参数已有默认值。每日任务固定在 UTC `01:00`，HTTP 超时固定为 45 秒，LLM 请求超时固定为 60 秒。凭证和个人邮箱使用 Secret，敏感值不会发送到前端。`ADMIN_TOKEN` 是管理工具密钥，不是 Control 密码。

仓库的 `wrangler.jsonc` 采用 Cloudflare 标准模板配置模式：
- **控制台托管域名与运行时变量**：`wrangler.jsonc` 不声明 `routes`，并启用 `"keep_vars": true`（不写死 `vars`）。自定义域名在 Cloudflare 控制台 `Settings → Domains & Routes` 中绑定（Workers Custom Domain），`CONTROL_PUBLIC_URL`、功能开关与重试参数等环境变量以及敏感密钥均在控制台 `Settings → Variables and Secrets` 中维护，部署不会覆盖它们；
- **通用架构配置入库**：`send_email`、`ratelimits`、`triggers.crons`、`durable_objects`、`migrations` 与 `observability` 统一由仓库 `wrangler.jsonc` 管理，无需额外在 Workers Builds 中注入覆盖变量；
- **显式重构建部署**：`pnpm run deploy` / `mise run deploy` 会先按选定 Wrangler 配置重新构建并校验 `dist/server/wrangler.json` 的 `userConfigPath`，再执行部署，避免误用 `pnpm build` 或 `test:e2e` 留下的产物。

| 变量 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `RETRY_MINUTES` / `EMAIL_RETRY_MINUTES` | var | `30` / `1` | RNGdle / 邮件重试间隔 |
| `RNGDLE_EMAIL` | Secret | 必填 | RNGdle 账号邮箱 |
| `MAIL_FROM` | Secret | 必填 | Cloudflare Email Sending 已 onboard 域名下的发件地址 |
| `MAIL_TO` | Secret | 必填 | 结果邮件收件人，可用逗号分隔多个地址 |
| `POEM_ENABLED`、`POEM_RETRY_MINUTES` | var | `false` / `5` | 诗歌开关 |
| `LLM_ENDPOINT`、`LLM_MODEL`、`LLM_MAX_TOKENS`、`LLM_MAX_ATTEMPTS`、`LLM_THINKING` | var | 见 `src/config.js` | 作诗模型参数 |
| `LLM_API_KEY` | Secret | 开启诗歌时必填 | 作诗模型密钥 |
| `RETURN_LIKES_*` 四项 | var | 关 / `60`/`10`/`7` | 回赞参数 |
| `CONTROL_PUBLIC_URL` | var | 必填 | 控制台公网地址 |
| `CONTROL_SESSION_DAYS` | var | `7` | 登录会话天数 |
| `CONTROL_PASSWORD` | Secret | 必填 | 控制台密码，8–512 个字符；修改后旧会话失效 |
| `ADMIN_TOKEN` | Secret | 必填 | 管理与备份接口密钥 |
| `INBOUND_AUTH_TO`、`INBOUND_AUTH_FROM` | Secret | 可选 | Cloudflare Email Routing 自动接收转发 magic-link 的收/发件白名单地址（`FROM` 默认为 `RNGDLE_EMAIL`） |

邮件使用 `wrangler.jsonc` 中名为 `EMAIL` 的 `send_email` 绑定。任意收件人发送需要 Workers Paid 套餐，并先在 Cloudflare `Email Service > Email Sending` 中 onboard 发信域名。当前部署使用 `notify.moeblue.top`，发件地址为 `rngdle-automation@notify.moeblue.top`；Cloudflare 会自动配置发信所需的 SPF、DKIM、DMARC 和 `cf-bounce` 退信记录。拥有 `Email Sending: Edit` 权限的 Token 也可运行 `mise run wrangler email sending enable notify.moeblue.top --zone-id <ZONE_ID>`。

本地使用 `mise run cloudflare init <url>` 从 `.dev.vars` 和本地默认值生成配置文件；`mise run cloudflare secrets` 上传其中的 Secret。

若需要本地专属配置覆盖（如限制 `allowed_sender_addresses` 或关闭 `workers_dev`），可在被忽略的 `wrangler.production.jsonc` 中维护，并通过 `mise run deploy:production`（或 `pnpm run deploy:production -- --dry-run`）显式构建并部署；也可通过构建环境变量 `RNGDLE_CONFIG` 或 `RNGDLE_CONFIG_JSON` 指定私有配置（二者互斥）。

Cloudflare Workers Builds 的构建命令可设为 `pnpm run ci:build`（或 `pnpm run build`），部署命令设为 `pnpm run deploy`。云端使用 Cloudflare 原生工具链与自动依赖安装，Node.js 和 pnpm 版本分别读取 `.node-version` 与 `package.json` 的 `packageManager`。

生产 `CONTROL_PUBLIC_URL` 从控制台 Worker 变量读取，备份中的 URL 不会覆盖它。Control 密码由 `CONTROL_PASSWORD` Secret 管理，可在 Cloudflare 控制台修改，或运行 `mise run wrangler secret put CONTROL_PASSWORD`。Durable Object 只保存会话和登录限流记录，修改密码后旧会话失效。Cookie 始终启用 Secure；本地开发通过 `.dev.vars` 提供环境变量。

技术依据：[Astro Cloudflare 适配器](https://docs.astro.build/en/guides/integrations-guide/cloudflare/)、[Durable Object Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)、[Cloudflare Email Sending Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)。
