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
- 可选回赞：轮询新的 `heart_received` 通知，为对方最近 7 天内的 roll 回点一次心；首启建立基线（代码默认关闭，当前生产已在 `cloudflare.config.ts` 开启）
- 使用 Cloudflare Workers AI 原生 `AI` 绑定作诗（无需任何模型 API Key）：生成后先经词块/变体严格校验，再由独立上下文的模型审稿把关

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
- 生产 RNGdle 失败 10 分钟重试，诗歌 10 分钟，邮件 1 分钟（代码内建回退默认分别为 30 / 5 / 1 分钟，生产值在 `cloudflare.config.ts` 中显式声明）
- 邮件发件人名称固定为 `RNGdle Today`，标题前缀固定为 `[RNGdle]`
- 已完成日期直接跳过；已有 roll 或诗歌会复用，不重复生成或提交
- 回赞生产默认开启，每 60 分钟检查一次，每天最多 10 次；同一用户的多个通知只回赞一次，已有自己的心或 roll 过旧时跳过
- 普通变量在 `cloudflare.config.ts` 声明并随部署同步，敏感凭证由 Workers Secrets 提供，修改后按对应方式生效
- Control Session 使用 Secure、HttpOnly Cookie，写操作要求同源和 CSRF Token
- 邮件服务接受请求后、状态保存前中断仍可能导致重复投递，系统不承诺严格一次发送

## 管理与备份

管理工具通过 `/__admin/*` 和 `ADMIN_TOKEN` Secret（Bearer Token）访问。Token 保存在被忽略的 `data/cloudflare-admin.json`，可用 `ADMIN_CREDENTIALS` 指定其他路径，`ADMIN_ORIGIN` 临时覆盖目标地址。旧版 `/__migration/*` 路由与 `MIGRATION_TOKEN` / `MIGRATION_CREDENTIALS` / `MIGRATION_ORIGIN` 变量已不再支持。

```bash
mise run cloudflare status
mise run cloudflare pause
mise run cloudflare resume
mise run cloudflare backup backups/workers.json
```

备份包含配置、Cookie、每日状态和回赞去重记录。恢复时先向空 Worker 导入，再验证并启用调度；登录密码沿用目标 Worker 的 `CONTROL_PASSWORD` Secret。旧版备份仍可导入，其中的 Control 密码哈希不会恢复。

## 配置与安全

项目仅支持 Cloudflare Workers。仓库已迁移到 Cloudflare 官方 `cf` CLI 与声明式配置 `cloudflare.config.ts`（配合 `@cloudflare/vite-plugin` 生成标准 Build Output），不再依赖 `wrangler`，并遵循 Cloudflare 官方配置最佳实践：

- **普通变量与域名单一事实来源（入库）**：`cloudflare.config.ts` 中的 `runtimeVars`、`domains`（`rngdle.moeblue.top`）、`workersDev: false`、`previewUrls: false` 以及 `send_email`（含 `allowedSenderAddresses`）、`ratelimits`、Cron `triggers`、Durable Object 绑定与声明式 `exports`、`observability`、`limits` 全部声明在代码中并随部署同步。不使用 `keep_vars` 或 `unsafe` 元数据，控制台 `Settings → Variables and Secrets` 中对普通变量的临时修改会在下次 `cf deploy` 时被配置覆盖（如需改普通变量，请修改 `cloudflare.config.ts` 后重新部署）。
- **Secrets 不入库、默认保留**：`RNGDLE_EMAIL`、`MAIL_FROM`、`MAIL_TO`、`CONTROL_PASSWORD`、`ADMIN_TOKEN` 以及可选的 `INBOUND_AUTH_TO` / `INBOUND_AUTH_FROM` 均不写入 `cloudflare.config.ts` 的 `env`，而是使用 Cloudflare Secrets。`cf deploy` 原生默认保留已有 Secrets，因此正常部署不会覆盖或删除线上任何 Secret。管理 Secret 使用 `pnpm exec cf workers secrets update <NAME> --worker rngdle-automation` 或 `mise run cloudflare secrets`（后者通过 `cf workers secrets bulk-edit` 从权限 `0600` 的临时文件上传）。
- **本地开发隔离**：本地开发将 `.dev.vars.example` 复制为 `.dev.vars`（不提交）。`cloudflare.config.ts` 只在 `!isPreview && mode === "development" && NODE_ENV !== "production"`（即 `astro dev`）时把 `.dev.vars` 合并为本地绑定，方便用本地 URL 或开关调试；`astro build`、`cf build`、`cf deploy` 和预览都使用 `runtimeVars` 的入库值，不会把本地 `.dev.vars` 烧进部署产物。`astro.config.mjs` 的 `remoteBindings` 也只在 `astro dev` 开启：构建预渲染、preview 测试与 `cf build` 完全不连接远端 Workers AI、不要求 Cloudflare 凭证。仓库根目录遗留的 `.env` 不参与 Worker 绑定加载。
- **声明式 Durable Object `exports` 单向说明**：按 Cloudflare 官方规则，从 `migrations` 迁到 `exports` 不迁移也不删除已有数据（现有 SQLite namespace 原样保留），但首次用 `exports` 部署后，后续部署就不能再退回旧式 `migrations` 配置。
- **显式重构建部署**：`pnpm run deploy` / `mise run deploy` 先执行 `pnpm exec cf build`，直接对照 `cloudflare.config.ts` 导出的 `runtimeVars` 校验 `.cloudflare/output/v1/workers/default/worker.config.json` 的 text 绑定键集合与 `env` 键白名单（并确认 `EMAIL`/`LOGIN_RATE_LIMITER`/`AUTOMATION`/`AI`/`ASSETS` 资源绑定、域名、Cron、DO `exports` 均正确且不含 `unsafe` 元数据），确认无本地变量或 Secret 混入后再用 `cf deploy --prebuilt` 部署刚生成的 Build Output。修改 `runtimeVars` 的值后无需改动部署脚本；新增或删除变量键时同步更新 `runtimeVars` 即可。传 `--dry-run`（`pnpm run deploy -- --dry-run`）可完整跑完构建与校验、只干跑上传而不发布。

| 变量 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `RETRY_MINUTES` / `EMAIL_RETRY_MINUTES` | var | `10` / `1` | RNGdle / 邮件重试间隔（生产入库值） |
| `RNGDLE_EMAIL` | Secret | 必填 | RNGdle 账号邮箱 |
| `MAIL_FROM` | Secret | 必填 | Cloudflare Email Sending 已 onboard 域名下的发件地址 |
| `MAIL_TO` | Secret | 必填 | 结果邮件收件人，可用逗号分隔多个地址 |
| `POEM_ENABLED`、`POEM_RETRY_MINUTES` | var | `true` / `10` | 诗歌开关与重试间隔（生产入库值） |
| `LLM_MODEL` | var | `@cf/deepseek-ai/deepseek-v4.1-flash-1214` | Workers AI 模型 ID（必须以 `@cf/` 开头） |
| `LLM_MAX_TOKENS`、`LLM_MAX_ATTEMPTS`、`LLM_THINKING` | var | `16384` / `3` / `max` | 单次最大输出 token 上限（`max_completion_tokens`，含推理 token）、每次阶段内生成+审稿轮数上限、推理档位（`disabled`/`none`/`low`/`high`/`max`） |
| `RETURN_LIKES_*` 四项 | var | `true` / `60` / `10` / `7` | 回赞开关、轮询分钟、每日上限、回看天数（生产入库值） |
| `CONTROL_PUBLIC_URL` | var | `https://rngdle.moeblue.top` | 控制台公网地址（在 `cloudflare.config.ts` 中声明） |
| `CONTROL_SESSION_DAYS` | var | `7` | 登录会话天数 |
| `CONTROL_PASSWORD` | Secret | 必填 | 控制台密码，8–512 个字符；修改后旧会话失效 |
| `ADMIN_TOKEN` | Secret | 必填 | 管理与备份接口密钥 |
| `INBOUND_AUTH_TO`、`INBOUND_AUTH_FROM` | Secret | 可选 | Cloudflare Email Routing 自动接收转发 magic-link 的收/发件白名单地址（`FROM` 默认为 `RNGDLE_EMAIL`） |

邮件使用 `cloudflare.config.ts` 中名为 `EMAIL` 的 `send-email` 绑定。任意收件人发送需要 Workers Paid 套餐，并先在 Cloudflare `Email Service > Email Sending` 中 onboard 发信域名。当前部署使用 `notify.moeblue.top`，发件地址为 `rngdle-automation@notify.moeblue.top`；Cloudflare 会自动配置发信所需的 SPF、DKIM、DMARC 和 `cf-bounce` 退信记录。也可使用 `cf` 的邮件命令（`mise run cf email-sending ...`）管理发信域名。

作诗使用 `cloudflare.config.ts` 中名为 `AI` 的 Workers AI 绑定（`bindings.ai()`），直接以 Worker 身份调用 Cloudflare 托管模型，不走外部 OpenAI 兼容 HTTP 接口，因此不需要 `LLM_API_KEY` 或 `LLM_ENDPOINT`（这两类旧环境变量即使存在也会被忽略，不会进入运行配置）。模型通过流式调用（只拼接 `delta.content` 正文、忽略推理 token）并设置 **120 秒请求超时**，避免高推理档位（`max`）长思考撞 60 秒网关无响应超时。本地开发默认 `.dev.vars` 中 `POEM_ENABLED=false`；若本地开启 `POEM_ENABLED=true`，`astro dev` 会通过 `dev: { remote: true }` 调用远端 Workers AI 进行推理（受本机 `cf auth login` 凭证与账号配额约束），而构建产物和预览测试不会携带本地变量。模型输出强制使用 `json_schema`（`strict: true`），并继续使用本地词块/变体匹配与独立上下文审稿双重校验。

本地使用 `mise run cloudflare init <url>` 从 `.dev.vars` 和本地默认值生成 `data/cloudflare-config.json` 与 `data/cloudflare-secrets.json`；`mise run cloudflare secrets` **默认读取 `data/cloudflare-config.json`**（也可指定旧备份 JSON 路径），结合本地 `.dev.vars` 中的 `CONTROL_PASSWORD`（缺省回退到已有 `data/cloudflare-secrets.json`）和管理凭证中的 `ADMIN_TOKEN` 重新生成并覆盖 `data/cloudflare-secrets.json`，再通过 `cf workers secrets bulk-edit` 只上传其中的 Secret（普通变量和未包含的其他 Secret 保持不变；直接手改 `data/cloudflare-secrets.json` 里的邮箱等配置不会生效，因为它们会被输入配置覆盖）。`secrets <备份> --local` 则写入本地 `.dev.vars` 并自动丢弃旧备份中的非 `@cf/` 模型与非法 `LLM_THINKING` 值。日常修改单个 Secret 推荐直接用 `cf workers secrets update <NAME> --worker rngdle-automation`；修改普通变量请直接编辑 `cloudflare.config.ts` 后重新部署。

Cloudflare Workers Builds 的构建命令可设为 `pnpm run ci:build`（或 `pnpm run build`），部署命令设为 `pnpm run deploy`。云端使用 Cloudflare 原生工具链与自动依赖安装，Node.js 和 pnpm 版本分别读取 `.node-version` 与 `package.json` 的 `packageManager`。若云端构建环境存在 `.dev.vars`（正常不会存在），`scripts/deploy.mjs` 的 `verifyBuildOutput` 也会拦截非 `runtimeVars` 的普通变量混入。

生产 `CONTROL_PUBLIC_URL` 由 `cloudflare.config.ts` 的 `runtimeVars` 提供（`configToEnv` 不会导出它，备份恢复也不会覆盖）。Control 密码由 `CONTROL_PASSWORD` Secret 管理，可在 Cloudflare 控制台修改，或运行 `pnpm exec cf workers secrets update CONTROL_PASSWORD --worker rngdle-automation` 按提示输入。认证前先运行 `pnpm exec cf auth login`（或在 CI 中设置 `CLOUDFLARE_API_TOKEN`），CLI 命令通过 `mise run cf <command>` 或 `pnpm exec cf <command>` 运行。Durable Object 只保存会话和登录限流记录，修改密码后旧会话失效。Cookie 始终启用 Secure。

技术依据：[Astro Cloudflare 适配器](https://docs.astro.build/en/guides/integrations-guide/cloudflare/)、[Durable Object Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)、[Cloudflare Email Sending Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)、[Workers AI Bindings](https://developers.cloudflare.com/workers-ai/configuration/bindings/)。
