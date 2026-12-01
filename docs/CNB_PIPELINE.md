# CNB 镜像同步（手动）

CNB **不再构建镜像**。所有镜像由 GitHub Actions 构建并发布到 GHCR；CNB 只通过手动按钮把已构建好的镜像同步一份到 CNB Docker 制品库。实现集中在 `.cnb.yml`、`.cnb/web_trigger.yml`、`scripts/cnb/**` 与本文档；`apps/**`、`e2e/**`、compose 文件不在其内。

## 触发方式

| 事件 | 配置位置 | 行为 |
| --- | --- | --- |
| `web_trigger_sync` | `.cnb.yml` 的 `"**"` | 点击分支详情页的「同步镜像到 CNB」按钮，同步 app 与 compiler |
| 云原生开发 `$: vscode` | `.cnb.yml` 的 `$` | 保持原有开发环境，未改动 |

按钮定义在 `.cnb/web_trigger.yml`：事件名 `web_trigger_sync`，无 `reg` 即所有分支可见，权限限 `owner` / `master` / `developer`。按钮只在 **代码 → 分支详情页** 出现，触发者仍需仓库写权限。**没有** `push` / `tag_push` 自动触发——镜像只在 GitHub 构建，CNB 不重复构建。

节点固定 `cnb:arch:amd64`、8 CPU，启用 `services: [docker]`，Job 镜像为 `node:22`（提供 node 与 git）。

### 超时与无输出看门狗

CNB 的 job 级 `timeout` 同时决定任务超时和「无输出」超时。每个 `stages` 里用 `script` 的条目都是一个 job：

| stage | `timeout` | 原因 |
| --- | --- | --- |
| 读取并校验版本 | 默认 | 秒级完成 |
| 同步 app 镜像 (GHCR → CNB) | `30m` | 约 144 MB，防挂死 |
| 同步 compiler 镜像 (GHCR → CNB) | `2h` | 约 5 GB 拉取可能长时间无输出 |

仅靠超时不够：`docker pull` 可能静默。因此 `sync-image.sh` 在拉取期间每 30 秒打印一行心跳（见下）。

## 版本来源

- **唯一来源**是 `package.json` 的 `version`（当前 `1.26.0`），脚本中没有硬编码版本号。`scripts/cnb/version.sh` 读取它并校验严格 `X.Y.Z`。
- 从 GHCR 拉取的是 **`:${version}`** 标签，不是 `:latest`。原因：GHCR 的 `latest` 由 `promote.yml` 在人工审批后移动；若 `package.json` 已升版本而 GHCR 的 `latest` 尚未移动，用 `latest` 会把旧镜像打成新版本。两者当前指向同一 digest，但语义不能混用。
- `web_trigger` 下 `CNB_IS_TAG` 为 false，tag 漂移检查不会触发；手动同步前需确认 `package.json` 的版本已在 GHCR 发布，否则 `docker pull` 会明确失败。

## 镜像来源与目标

使用**非同名制品**形式：仓库路径作命名空间，每个组件一个独立制品。以 `CNB_REPO_SLUG_LOWERCASE=wilson-lyc/aldine` 为例：

| 组件 | 源（GHCR） | 目标（CNB Docker 制品库） |
| --- | --- | --- |
| app | `ghcr.io/wilson-lyc/aldine-app:<version>` | `docker.cnb.cool/wilson-lyc/aldine/aldine-app:<version>` 和 `:latest` |
| compiler | `ghcr.io/wilson-lyc/aldine-compiler:<version>` | `docker.cnb.cool/wilson-lyc/aldine/aldine-compiler:<version>` 和 `:latest` |

每次同步都会推送 `:${version}` 与 `:latest`。升 `package.json` 版本后再点按钮，新版本 tag 出现且 `latest` **自动指向新版本**，不需要判断版本大小。同版本重复同步会重新拉取并覆盖，结果与首次一致（幂等）。

CNB 是 GHCR 的副本，因此版本 tag 会按 GHCR 的内容刷新——这是为了替换早期 CNB 自构建流水线留下的旧镜像。仓库的发布不可变语义仍以 GHCR 为准。

脚本参数可通过环境变量覆盖：`GHCR_REGISTRY`（默认 `ghcr.io`）、`GHCR_OWNER`（默认 `wilson-lyc`）、`CNB_DOCKER_REGISTRY`（默认 `docker.cnb.cool`）、`CNB_REPO_SLUG_LOWERCASE`（流水线注入）。

### 为什么用 pull / tag / push

`docker buildx imagetools create` 只能在**同一 registry** 内基于已存在的 manifest 创建新 tag，不能跨仓从 GHCR 复制到 CNB。因此用 `docker pull` → `docker tag` → `docker push`，不依赖 `skopeo` / `crane`。结果是单架构 amd64，与旧 CNB 流水线一致；GHCR 仍保留 amd64 + arm64 多架构。

## 拉取期间的同步心跳

`sync-image.sh` 在 `docker pull` 期间启动一个轻量后台心跳，每 30 秒打印一行 `[heartbeat] pulling <artifact> (<version>) ...`。心跳子进程在拉取结束（成功或失败）时都会被清理，避免遗留孤儿进程。间隔可用 `CNB_HEARTBEAT_INTERVAL`（正整数秒）覆盖，便于本地验证。

## 权限

`web_trigger` 属于可信事件（不在 CNB 的不可信事件列表中），流水线注入的 `CNB_TOKEN` 含 `registry-package:rw`，可推送当前仓库的 Docker 制品库；按钮本身还要求仓库写权限。`CNB_TOKEN_USER_NAME` 固定为 `cnb`。

拉取 GHCR 公开镜像无需登录；私有镜像可设置 `GHCR_TOKEN`（可选）让脚本先登录 GHCR。不要在外部脚本里使用真实 `CNB_TOKEN` / `GHCR_TOKEN`，也不要把它们写入仓库文件。

## 从 CNB 拉取镜像

制品库需要认证，先登录再拉取：

```bash
docker login docker.cnb.cool -u cnb -p "$CNB_TOKEN"

docker pull docker.cnb.cool/wilson-lyc/aldine/aldine-app:1.26.0
docker pull docker.cnb.cool/wilson-lyc/aldine/aldine-compiler:1.26.0

# 跟随最近一次同步（latest 会移动）
docker pull docker.cnb.cool/wilson-lyc/aldine/aldine-app:latest
docker pull docker.cnb.cool/wilson-lyc/aldine/aldine-compiler:latest
```

## 与 GitHub Actions / GHCR 的关系

- GHCR 构建链路（`.github/workflows/build-image.yml`、`promote.yml`、`release.yml`、`main-images.yml`）**保持不动**；CNB 只同步，不构建。
- 语义差异：GHCR 的 `latest` 由 `promote.yml` 人工审批后移动；CNB 的 `latest` 由每次手动同步移动，两边可能不一致——部署时按版本 tag 固定即可避免漂移。
- 现有 compose 文件里的版本 pin 仍指向 GHCR；CNB 镜像是可替换的镜像来源，替换时只需改 compose 中的 image 地址，不需要改应用代码。
- `main` / `main-full` 是维护者实例的滚动 tag，不属于发布语义，CNB 同步不生产它们。

## 回滚

把部署的镜像 tag 改回一个已同步过的旧版本（如 `:1.25.0`）即可回滚。要让 `latest` 回退，可把 `package.json` 改回旧版本后同步，或用有写权限的令牌手动 `docker pull <旧版本 tag>` 后重新 `docker tag` 并 `docker push :latest`。修复问题应升版本后新发，而不是长期停留在旧 tag。

## 脚本

- `scripts/cnb/version.sh` — 读取并校验版本；`--value` 只输出版本号，`--no-tag-check` 跳过 tag 检查。
- `scripts/cnb/sync-image.sh <artifact-name>` — 登录 CNB（可选登录 GHCR）→ `docker pull` + 心跳 → `docker tag` 到 `:${version}` 和 `:latest` → `docker push` 两个 tag → `docker manifest inspect` 校验。`CNB_DRY_RUN=1` 只打印计划，不登录、不拉取、不推送，也不会使用真实令牌。

## 验证（不联网、不推送）

```bash
bash -n scripts/cnb/version.sh scripts/cnb/sync-image.sh
bash scripts/cnb/version.sh              # ALDINE_VERSION=1.26.0
bash scripts/cnb/version.sh --value      # 1.26.0

# YAML 解析（Node 的 yaml 包）
node -e 'const fs=require("fs");const y=require("yaml");const c=y.parse(fs.readFileSync(".cnb.yml","utf8"));console.log(Object.keys(c));console.log(c["**"].web_trigger_sync[0].stages.map(s=>s.script))'
node -e 'const fs=require("fs");const y=require("yaml");console.log(JSON.stringify(y.parse(fs.readFileSync(".cnb/web_trigger.yml","utf8"))))'

CNB_DRY_RUN=1 CNB_REPO_SLUG_LOWERCASE=wilson-lyc/aldine CNB_TOKEN=fake \
  bash scripts/cnb/sync-image.sh aldine-app
```

用假 `docker` 可在非 dry-run 下离线验证命令序列：让 `docker` 把每次调用追加到临时文件并对 `manifest inspect` 返回 0，运行脚本后检查文件里依次出现 `login`、`pull`、`tag`（两次）、`push`（两次）与两次 `manifest inspect`，确认无心跳进程残留。

心跳也可离线验证：把假 `docker` 的 `pull` 分支改成 `sleep 3`，设 `CNB_HEARTBEAT_INTERVAL=1` 运行非 dry-run，即可看到 `[heartbeat] pulling ...` 行并在结束后确认无残留心跳进程。
