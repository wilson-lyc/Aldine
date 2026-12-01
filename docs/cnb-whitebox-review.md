# CNB 远程接入 + 镜像流水线白盒走读报告

> 补记（2026-12-01）：本报告是 2026-11-30 的时点快照，其中 DevOps 章节描述的是旧的**构建型**流水线（`scripts/cnb/build-push.sh`，`push` / `tag_push` 自动构建）。镜像发布已改为**手动同步**（`scripts/cnb/sync-image.sh`，`web_trigger_sync`）；当前规则以 `docs/CNB_PIPELINE.md` 为准，原行号引用仅作历史记录。

- 评审人：测试工程师（独立 QA，QA 门已开）
- 日期：2026-11-30
- 范围：后端 `apps/server/src/{cnb.ts,remote-types.ts,remotes.ts,routes.ts,oauth.ts,db/types.ts,gitops.ts,store.ts}`、`apps/server/test/cnb.test.mjs`、`e2e/tests/{mock-cnb.mjs,33-remotes.spec.ts}`、`e2e/playwright.config.ts`；前端 `apps/web/src/{api.ts,remotes.tsx,__tests__/remotes.test.ts}` 及其余被改组件；DevOps `.cnb.yml`、`scripts/cnb/{version.sh,build-push.sh}`、`docs/CNB_PIPELINE.md`。
- 方法：逐文件静态走读 + 对照 `https://api.cnb.cool/swagger.json`（Swagger 2.0，203 paths / 333 definitions，下载后本地解析）+ 单测/类型检查/脚本实跑 + 官方文档核对。未修改任何他人文件。

## 结论

**通过（F1/F2 修复已复验关闭）。** 初评结论为「暂不通过（F1 Medium）」；后端工程师修复后，我按 t4 独立复验，F1/F2 均已关闭。剩余 F3/F4 为测试覆盖缺口、F5 为环境阻断，均不阻断合并。

CNB 作为第四个 provider 的接口契约、注册路由、类型联合、token 安全、分页、前端描述符与流水线版本/tag 规则均与 swagger 与官方文档一致，自动化单测全部通过。

## Findings

| ID | 严重级别 | 位置 | 一句话 |
| --- | --- | --- | --- |
| F1 | Medium → **已修复关闭** | `apps/server/src/cnb.ts:181-195`、`apps/server/src/remote-types.ts:113-125` | 201 空 body 触发 JSON 解析异常，回退分支不可达，发布被误报失败 |
| F2 | Low → **已修复关闭** | `apps/server/src/cnb.ts:44-68,146`、`apps/server/src/remote-types.ts:102-109` | `CNB_API_BASE` 一旦在生产被设置，会同时重定向 token 并关闭 clone URL 源校验 |
| F3 | Low（测试缺口） | `e2e/tests/33-remotes.spec.ts:310-451`（对照 `526-556`） | CN-6 撤销 token / Reconnect 流程无 e2e 覆盖 |
| F4 | Low（测试缺口） | `e2e/tests/33-remotes.spec.ts:54-73`、`apps/server/test/cnb.test.mjs:173-181` | `REMOTE_PROVIDERS` 隐藏 CNB、多页遍历仅单测覆盖，e2e 未覆盖 |
| F5 | Info | 环境 `/etc/gitconfig`、缺失 `libglib-2.0.so.0` | E2E 与部分 server 单测被环境阻断（非代码失败） |

### F1 — `createRepo` 对 201 空响应体抛 JSON 解析异常（Medium）

- **触发条件**：真实 CNB 按 swagger 返回 `POST /{slug}/-/repos` 201 且无 body（swagger 中 `"201": {"description": "Created"}`，无 `schema`）。`api()` → `jsonResponse()` 对任何非 204 响应执行 `await res.json()`；空 body 抛 `SyntaxError: Unexpected end of JSON input`（已用 Node 24 `new Response('',{status:201}).json()` 复现）。
- **影响**：仓库**已成功创建**，但 `publish` 路由 `createRepo` 的 catch（`routes.ts:3800-3803`）把它变成 400 `Could not create the repository: Unexpected end of JSON input`。`explainCreateRepoFailure`（`sync-errors.ts:119-128`）只处理 `RemoteApiError`，无法归类。用户重试将撞到 409 `name-taken`（`cnb.test.mjs:93` 的 mock 行为与 swagger 的 409 一致），陷入「建了却说没建」的状态。`cnb.ts:167-168` 的回退分支在此情形下永远走不到。
- **为何测试没发现**：两处 mock（`cnb.test.mjs:95`、`mock-cnb.mjs:131`）都返回带 JSON body 的 201，与 swagger 声明不一致，恰好掩盖了该路径。
- **修复建议**：对 `createRepo` 使用 `apiResponse` 而非 `api`，对 201 允许空 body（捕获解析异常或先看 `content-length`），成功即按 `slug/name` 合成 `RemoteRepo`；并保持 `created?.path` 存在时优先 `mapRepo`。补一用例：mock 返回 201 空 body 时 `createRepo` 仍返回正确 `fullName/cloneUrl`。

### F2 — `CNB_API_BASE` 在生产被设置会同时重定向 token 并关闭源校验（Low，配置风险）

- **触发条件**：`process.env.CNB_API_BASE` 非空（例如把 e2e 的 `CNB_API_BASE=http://localhost:4925` 带进生产 compose）。
- **影响**：`apiBase()`（`cnb.ts:42-44`）把所有 REST 请求（含 `Authorization: Bearer <pat>`）发往任意 host；`apiOverridden()`（`cnb.ts:122`）返回 true，`checkCloneUrl`（`remote-types.ts:103`）立即放行，不再校验 https 与 `cnb.cool` 源，git 可能被指向 `file://` 或外部 host。
- **现状**：README / deploy 文档已明确「test override only, never set in production」，但代码层无启动告警或 `NODE_ENV` 限制。
- **修复建议**：将 override 限定在测试构建（如仅允许 `NODE_ENV=test`），或在服务启动时检测到该变量就打印醒目告警；`checkCloneUrl` 的源校验不应完全依赖 API override 开关，至少对 `file:` 等明显危险协议始终拒绝。

### F3 — CNB 撤销 token / Reconnect 无 e2e 覆盖（测试缺口）

- CNB e2e suite（`33-remotes.spec.ts:310-451`）覆盖 connect、import（含 URL 发现未列出的仓库）、Push、外部 commit 回拉、branch、PR、publish；但 `CN-6`（用户故事 `docs/USER_STORIES.md:235`）声称的「revoked token → reconnect」只在 `cnb.test.mjs:210` 做了 401 映射单测。GitLab 有对应 e2e（`33-remotes.spec.ts:526-556`），CNB 没有。
- **影响**：`tokenRefused` → `cnb-reconnect` → `cnb-access-dialog` 的 editor 链路未端到端验证；mock 已支持 `bad` token 返回 401，补测成本低。
- **建议**：复制 GitLab 过期 token 用例，断言 `cnb-reconnect` 的 title、对话框文案与重连后恢复同步。

### F4 — `REMOTE_PROVIDERS` 隐藏 CNB、多页遍历未做 e2e（测试缺口）

- `/api/remotes lists all four providers`（`33-remotes.spec.ts:64-73`）只验证默认全开；`providers()` 过滤逻辑由 `remotes.test.mjs:214` 单测覆盖，但无「启动服务器时 `REMOTE_PROVIDERS=github,gitlab,gitea`，CNB 路由 404 且前端不显示」的 e2e（CN-7）。CNB 多页遍历只在 `cnb.test.mjs:173-181` 用 `maxItems=2` 验证，e2e mock 仓库数小于一页。
- **建议**：加一条 e2e 启动参数变体，并在 `mock-cnb.mjs` 播撒 >1 页仓库以走满 `pageAll`（`cnb.ts:64-75`）。

### F5 — 环境阻断（非代码失败，记为测试缺口）

- **E2E**：`ldconfig -p | grep libglib-2.0.so.0` 为 0，Chromium 缺系统库，E2E 实跑被阻断（与任务描述一致）。
- **Server 单测**：`/etc/gitconfig` 设置 `gpg.program=/usr/local/bin/cnb-gpgsign`、`commit.gpgsign=true`，凡调用普通 `git commit` 的测试会失败。`remotes.test.mjs` 断言本身通过（`remotes: all assertions passed`），随后的 scrub 步骤崩溃；`npm run test:unit` 为 78/172 文件通过，其余均为同一 git 签名原因，与 CNB 改动无关。CNB 专项 `test:cnb` 因显式 `--no-gpg-sign` 不受影响，全部通过。

## 复验记录（t4，F1/F2 修复后）

- **F1 已关闭**：`remote-types.ts:113-125` 的 `jsonResponse` 对 204 直接返回 `null`，对其他 2xx 先 `res.text().trim()`，空串返回 `null`、非空才 `JSON.parse`，不再对空 body 抛 `SyntaxError`。`cnb.ts:181-195` 的 `createRepo` 改用 `apiResponse` 解构 `{ body: created }`，`created?.path` 存在时仍优先 `mapRepo`，否则按 `slug/name` 合成 `RemoteRepo`（含 canonical clone URL 与请求 visibility）。新增用例 `cnb.test.mjs:223-228` 明确断言 201 空 body 下的 `fullName/cloneUrl/private`；e2e mock `mock-cnb.mjs:31,82,135` 增加一次性 `/__empty-create` 开关且默认仍返回带 body 201，不改变既有 e2e 语义。
- **F2 已关闭**：`cnb.ts:44-68` 新增 `testOverride()`，仅当 `NODE_ENV !== 'production'` 且 `CNB_API_BASE` 是 loopback `http://`（`localhost` / `127.0.0.1` / `[::1]`）时生效，其余值（含生产、非 loopback、格式错误）一律忽略并在 `cnb.ts:62-64` 打印醒目 `console.warn`；`apiBase()` 与 `cnb.apiOverridden()`（`cnb.ts:146`）均基于同一函数，源校验不会被无关环境变量关闭。新增 `cnb.test.mjs:144-161` 两条用例：`NODE_ENV=production` 与非 loopback override 下 `apiBase()` 保持 `https://api.cnb.cool`、`apiOverridden()===false`，且 `file://` clone URL 仍被拒绝。token 不会外发到非 loopback 主机。
- **残留说明（可接受）**：loopback + 非生产 override 下 `checkCloneUrl` 仍放行 `file://`，这是 e2e 真实 bare repo 夹具的必要条件；生产环境 `NODE_ENV=production` 时 override 整体失效，https/源校验始终生效，故无生产暴露面。开发/测试环境若故意配置 loopback mock，则本来就处于受控测试态。
- **复验验证结果**：`npm run test:cnb -w apps/server` 全绿（含新增 3 项断言）；`npm run typecheck -w apps/server` 通过；`node --check e2e/tests/mock-cnb.mjs` 通过。F5 所列 gpg/libglib 环境阻断与本次修复无关。

## 已核验通过项（无 finding）

1. **接口契约与 swagger 逐项一致**（下载解析 `swagger.json` 后核对）：
   - `GET /user` → `dto.UsersResult{username,nickname}`；`GET /user/repos?page=&page_size=&search=` → `dto.Repos4User[]`；`GET /user/groups?page=&page_size=` → `dto.OrganizationAccess[]{path,name}`；`GET /{repo}/-/git/head` → `openapi.HeadRef{name}`；`GET /{repo}/-/git/branches?page=&page_size=` → `api.Branch[]{name}`；`POST /{slug}/-/repos` → `dto.CreateRepoReq{name,visibility:public|private|secret}`；`POST/GET /{repo}/-/pulls` → `api.PullCreationForm{title,head,base,body}` / `api.PullRequest{number,head.ref,base.ref}`。全部 `security: [{BearerAuth: []}]`，`produces: application/vnd.cnb.api+json`。枚举值、分页参数名、PR ref 形态（`refs/heads/<name>`，由 `refName` 归一化）均正确。
   - 综合scope（`account-profile:r` 等）为 CNB 真实 scope 名，UI 文案使用 token 页的「常见场景」名称，二者不冲突。
2. **注册与类型联合**：`ALL=[github,gitlab,gitea,cnb]`（`remotes.ts:12`）；`RemoteProviderId`、`RemoteLink.provider`、web `RemoteProviderId`、`REMOTES` 描述符、测试期望五处均已含 `cnb`；全仓 grep 无遗漏的硬编码 provider 列表。`oauthEnabled()=false` + `connectUrl/exchangeCode` 抛错 + `/api/remotes/cnb/oauth` 404（`cnb.test.mjs:226-227`）确认 PAT-only；`serviceConnection()` 仍仅 GitLab。
3. **token 安全**：`injectToken` 用固定用户 `cnb` 且 `encodeURIComponent`（`gitops.ts:1306-1309`；`cnb.ts:204-207`）；clone 后 `set-url origin` 去凭据、错误经 `stripCreds` 清洗（`gitops.ts:1325-1327,1290-1296`）；无 CNB token 写入日志/git config 的代码路径。`checkCloneUrl` 拒绝非 https 与外部源（`cnb.test.mjs:151-160` 覆盖）。
4. **分页与错误映射**：`pageAll` 空页结束 + 40 页上限（`cnb.ts:63-75`），短页不提前结束（`cnb.test.mjs:178`）；`jsonResponse` 保留 upstream status → `RemoteApiError`，401 触发 reconnect（`cnb.test.mjs:210`）。
5. **前端**：所有 testid 由 `${provider}-*` 动态生成（`RemoteConnect/RemoteImport/RemoteSync/RemotePublish`），`cnb-*` 无需硬编码；`selfHosted=false/baseUrlRequired=false` 故无 `cnb-baseurl`，token 页固定 `https://cnb.cool/profile/token`（`remotes.tsx:97-110`，`33-remotes.spec.ts:162-167`）。未改动任何 visual editor 文件，`clicks/context` 等视觉单测通过。
6. **流水线**：版本号唯一来自 `package.json`，`version.sh --value` 输出 `1.26.0`，无硬编码；HEAD `v*` tag 与 `CNB_IS_TAG+CNB_BRANCH` 双路径漂移校验（`version.sh:55-86`）；`docker manifest inspect` 守卫版本 tag 不可覆盖、`latest` 可移动（`build-push.sh:81-96`）；`docker login docker.cnb.cool -u cnb -p ${CNB_TOKEN}` 与 CNB 官方文档逐字一致；`CNB_TOKEN` 仅运行时从 env 读取且未入库；`cnb:arch:amd64`、`node:22`、`services:[docker]` 均符合官方语法。amd64-only 与 full/medium 取舍已在 `docs/CNB_PIPELINE.md:60-73` 文档化（`TAG_SUFFIX` 未实现的注意项也已注明）。

## 测试执行记录

| 检查 | 结果 |
| --- | --- |
| `npm run test:cnb -w apps/server` | 通过（`cnb.test: all checks passed`） |
| `npm run test -w apps/web` | 通过（81 files / 766 tests） |
| `npm run typecheck -w apps/web` / `-w apps/server` | 通过（exit 0） |
| `npx tsx apps/server/test/remotes.test.mjs` | 断言通过，进程末尾被环境 gpg 配置阻断（F5） |
| `bash -n scripts/cnb/*.sh`、`version.sh`、`CNB_DRY_RUN=1 build-push.sh` | 通过（版本 1.26.0，镜像名/守卫生效） |
| E2E（`33-remotes.spec.ts`） | 环境缺 libglib，未实跑（F5） |
