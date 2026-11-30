# CNB 云原生构建与 Docker 制品库发布

本流水线在 CNB 上**并行**构建并发布 Aldine 镜像，不替换现有的 GitHub Actions / GHCR 链路。所有实现集中在 `.cnb.yml`、`scripts/cnb/**` 与本文档；`apps/**`、`e2e/**`、compose 文件、README/CHANGELOG 不在其内。

## 触发条件

| 事件 | 配置位置 | 行为 |
| --- | --- | --- |
| `main` 分支 `push` | `.cnb.yml` 的 `main.push` | 构建并发布 app、compiler 镜像 |
| `v*` tag `tag_push` | `.cnb.yml` 的 `v*.tag_push` | 同上，并额外校验 tag 与 package.json 版本一致 |
| 云原生开发 `$: vscode` | `.cnb.yml` 的 `$` | 保持原有开发环境，未改动 |

两条发布路径复用同一段 YAML 锚点（`&cnb_publish` / `*cnb_publish`），避免配置漂移。构建节点固定 `cnb:arch:amd64`，8 CPU，启用 `services: [docker]`，Job 镜像为 `node:22`（提供 node 与 git）。

### 超时与无输出看门狗

CNB 的 `_job` 级 `timeout` 同时决定任务超时和「无输出」超时。每个 `stages` 里用 `script` 的条目都是一个 job，因此在对应 stage 上声明：

| stage | `timeout` | 原因 |
| --- | --- | --- |
| 读取并校验版本 | 默认 | 秒级完成 |
| 构建并推送 app 镜像 | `30m` | 正常构建远短于此，但仍需防挂死 |
| 构建并推送 compiler 镜像 (medium) | `4h` | `tlmgr` 安装约 3058 个宏包，大包下载可能长时间无输出 |

仅靠 `timeout: 4h` 还不够：`docker build` 默认输出会缓冲，而 tlmgr 静默下载仍可能被看门狗判定为「无输出」。因此 `build-push.sh` 还加了 `--progress=plain` 和每 30 秒一行的心跳（见下）。

## 版本来源与同步规则

- **唯一来源**是 `package.json` 的 `version`（当前 `1.26.0`），流水线中**没有硬编码版本号**。`scripts/cnb/version.sh` 读取它、校验严格 `X.Y.Z` 格式，并输出 `ALDINE_VERSION=...` 供后续步骤复用。
- 若 **HEAD 上存在 `v*` git tag**，脚本会逐个比对：tag 去掉 `v` 后必须等于 package.json 版本，否则立即失败，防止 CNB 分支版本漂移。HEAD 没有 tag 时跳过该检查。
- 在 `tag_push` 中 CNB 会把 `CNB_BRANCH` 设为 tag 名、`CNB_IS_TAG=true`，脚本也据此校验（浅克隆没有本地 tag 时仍然生效）。
- 每次发布都会给镜像打两个 tag：精确版本（如 `1.26.0`）与 `latest`。
  - **版本 tag 不可覆盖**：推送前用 `docker manifest inspect` 检查，已存在则**跳过该制品**，不覆盖、不失败。
  - **`latest` 允许移动**：每次真正成功发布的制品都会更新它的 `latest`；被跳过的制品保持原样（它上一次发布时 `latest` 已指向同一版本）。
- **同版本重试会跳过已发布制品**：`main` 上当前版本若已发布过 app，`build-push.sh` 会打印 `[skip]` 及原因、跳过 app 的构建与推送，但继续构建并发布缺失的制品（例如 compiler），流水线整体成功。想重新发布某个制品必须升 `package.json` 版本；跳过不等于覆盖。

## 构建期心跳（防无输出看门狗）

`build-push.sh` 用 `docker build --progress=plain` 让构建步骤持续输出；非 dry-run 构建期间再启动一个轻量后台心跳，每 30 秒打印一行 `[heartbeat] building <artifact> (<version>) ...`，让 tlmgr 静默下载大包时也始终有输出。心跳子进程在构建结束（成功或失败）时都会被清理，避免遗留孤儿进程或污染后续 push 阶段。间隔可用 `CNB_HEARTBEAT_INTERVAL`（正整数秒）覆盖，便于本地验证。

## 镜像地址

使用**非同名制品**形式：仓库路径作命名空间，每个组件一个独立制品，避免 app 与 compiler 挤进同一个同名制品互相覆盖。以 `CNB_REPO_SLUG_LOWERCASE=wilson-lyc/aldine` 为例：

| 组件 | 镜像 | 构建上下文 / Dockerfile |
| --- | --- | --- |
| app | `docker.cnb.cool/wilson-lyc/aldine/aldine-app` | `.` / `apps/server/Dockerfile` |
| compiler (medium) | `docker.cnb.cool/wilson-lyc/aldine/aldine-compiler` | `apps/compiler` / `apps/compiler/Dockerfile` |

实际 tag 形如 `:1.26.0` 与 `:latest`。制品路径中的 `${CNB_DOCKER_REGISTRY}` 与 `${CNB_REPO_SLUG_LOWERCASE}` 由流水线注入，不写死在脚本里（脚本对两者提供默认值，便于本地 dry-run）。

## 拉取镜像

制品库需要认证，先登录再拉取：

```bash
docker login docker.cnb.cool -u cnb -p "$CNB_TOKEN"

docker pull docker.cnb.cool/wilson-lyc/aldine/aldine-app:1.26.0
docker pull docker.cnb.cool/wilson-lyc/aldine/aldine-compiler:1.26.0

# 跟随最新发布（latest 会移动）
docker pull docker.cnb.cool/wilson-lyc/aldine/aldine-app:latest
docker pull docker.cnb.cool/wilson-lyc/aldine/aldine-compiler:latest
```

`CNB_TOKEN_USER_NAME` 固定为 `cnb`。**权限要求**：拉取需要对应制品库的读权限；流水线推送依赖 CNB 在可信事件（`push` / `tag_push`）中注入的临时 `CNB_TOKEN`，它对当前仓库的 Docker 制品库有写权限。公开仓库的流水线令牌只能访问公开仓库/制品库；fork 仓库或不可信事件的令牌权限更受限。不要在外部脚本里使用真实 `CNB_TOKEN`，也不要把它写入仓库文件。

## 与 GitHub Actions / GHCR 的关系

- GHCR 链路（`.github/workflows/build-image.yml`、`promote.yml`、`release.yml`、`main-images.yml`）**保持不动**，与本流水线并行。
- 语义差异：GHCR 的 `latest` 由 `promote.yml` 在人工审批后移动；CNB 的 `latest` 在每次成功发布后移动。GHCR 的版本 tag 同样不可覆盖，两边一致。
- 现有 compose 文件里的版本 pin 仍指向 GHCR；CNB 镜像是可替换的镜像来源，替换时只需改 compose 中的 image 地址，不需要改应用代码。
- `main` / `main-full` 是维护者实例的滚动 tag，不属于发布语义，CNB 流水线不生产它们。

## 架构范围

**仅 amd64**。`runner.tags: cnb:arch:amd64` 固定单架构节点，使用普通 `docker build` / `docker push`，不生成多架构 index。取舍：compiler（含 TeX Live）单架构镜像已达约 5 GB，跨架构构建会显著拉长耗时并放大制品库存储；GHCR 仍以原生 runner 提供 amd64 + arm64，需要 arm64 的用户继续使用 GHCR。

## compiler 变体取舍

`apps/compiler/Dockerfile` 提供 `medium`（默认）与 `full`（约 9 GB，需 `TEXLIVE_SCHEME=full`）两个 scheme。CNB 流水线**只发布 medium**，因为它是 Dockerfile 与 GHCR 默认发布的变体，`full` 是 opt-in 且体积翻倍。需要时可在 `.cnb.yml` 增加一个 stage，复用同一脚本：

```yaml
- name: 构建并推送 compiler 镜像 (full)
  script: bash scripts/cnb/build-push.sh aldine-compiler apps/compiler apps/compiler/Dockerfile TEXLIVE_SCHEME=full TAG_SUFFIX=-full
```

（当前 `build-push.sh` 不处理 `TAG_SUFFIX`，启用 full 前需先让脚本支持该参数。）

## 脚本

- `scripts/cnb/version.sh` — 读取并校验版本、检查 git tag 漂移；`--value` 只输出版本号，`--no-tag-check` 跳过 tag 检查。
- `scripts/cnb/build-push.sh <artifact> <context> <dockerfile> [KEY=VALUE ...]` — 登录、版本 tag 不可覆盖守卫（已存在则打印 `[skip]` 并跳过该制品）、`docker build --progress=plain` + 心跳、推送版本 tag 与 `latest`、推送后校验。`PACKAGES_REFRESH` 固定取版本号，用于让 Dockerfile 中的系统包步骤随版本刷新（与 GHCR 一致）。`CNB_HEARTBEAT_INTERVAL` 可调心跳间隔（默认 30s）。

## 首次发布与回滚

1. 确认流水线的 `CNB_TOKEN` 对 `wilson-lyc/aldine` 的 Docker 制品库有写权限。
2. 确认 `package.json` 版本就是希望发布的版本；若要带 tag，推送与之一致的 `v<version>` tag（如 `v1.26.0`）。
3. 推送 `main` 或 tag 触发流水线。首次发布时版本 tag 不存在，守卫通过；登录 → 构建 → 推送两个 tag → 校验。若某个制品的版本 tag 已存在（例如首次只成功发布了 app），该制品会被跳过并打印 `[skip]`，其余制品照常发布——这就是同版本重试的正确行为。
4. 回滚：版本 tag 不可变，不能重发同一个版本。把部署的镜像 tag 改回一个已发布过的旧版本（如 `:1.25.0`）即可回滚；若必须让 `latest` 回退，用有写权限的令牌手动 `docker pull <旧版本 tag>` 后重新 `docker tag` 并 `docker push :latest`。修复问题应升版本后新发，而不是覆盖旧 tag。

## 验证（不联网、不推送）

```bash
bash -n scripts/cnb/version.sh scripts/cnb/build-push.sh
bash scripts/cnb/version.sh              # ALDINE_VERSION=1.26.0
bash scripts/cnb/version.sh --value      # 1.26.0

# YAML 解析（用任意 YAML 解析器；下例为 Node 的 yaml 包）
node -e 'const fs=require("fs");const y=require("yaml");const c=y.parse(fs.readFileSync(".cnb.yml","utf8"));console.log(c.main.push[0].stages.map(s=>[s.name,s.timeout]))'

CNB_DRY_RUN=1 CNB_REPO_SLUG_LOWERCASE=wilson-lyc/aldine CNB_TOKEN=fake \
  bash scripts/cnb/build-push.sh aldine-app . apps/server/Dockerfile
```

`CNB_DRY_RUN=1` 只计算并打印版本、镜像名、tag、`--progress=plain` 与心跳计划，不登录、不构建、不推送，也**不会使用真实 `CNB_TOKEN`**。

用假 `docker` 模拟「已存在的 tag」，可在 dry-run 中验证 skip 分支，全程无网络、无真实令牌：

```bash
shim="$(mktemp -d)"
cat > "$shim/docker" <<'EOF'
#!/usr/bin/env bash
[ "$1" = manifest ] && [ "$2" = inspect ] && exit 0   # 假装 tag 已存在
exit 1
EOF
chmod +x "$shim/docker"
PATH="$shim:$PATH" CNB_DRY_RUN=1 CNB_REPO_SLUG_LOWERCASE=wilson-lyc/aldine \
  bash scripts/cnb/build-push.sh aldine-app . apps/server/Dockerfile  # 打印 [skip] 后退出 0
rm -rf "$shim"
```

心跳也可离线验证：把假 `docker` 的 `build` 分支改成 `sleep 3`，`manifest inspect` 用临时文件模拟「构建前不存在、推送后存在」，设 `CNB_HEARTBEAT_INTERVAL=1` 运行非 dry-run，即可看到 `[heartbeat] building ...` 行并在结束后确认无心跳进程残留。
