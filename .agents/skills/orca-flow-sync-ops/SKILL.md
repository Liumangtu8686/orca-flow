---
name: orca-flow-sync-ops
description: 上游同步发布工作流的第 1 节点。幂等检测 upstream、scripts/release-flow 与 release-flow.yml，缺则自举并单独提交，齐则输出「基建已就绪，跳过部署」。
---

# orca-flow-sync-ops

编排台第 1 节点：基础设施检测与自举。后续节点才运行拉取、门禁、预览和打标签。本节点不执行那四步。

技能必须留在 `.agents/skills/orca-flow-sync-ops/SKILL.md`。`WorkflowSkillsBridge.listSkills` 通过 `buildSkillDiscoverySources` 扫描仓库根 `.agents/skills`（`sourceKind: repo`），选择器显示 frontmatter `name`。`.orca/skills` 不在扫描根中。该目录被 `/.agents/skills/` 忽略；本文件已强制跟踪，不要移动、取消跟踪或改 `name`。

## 边界

只允许新增或修复下列路径，外加本机 `.git/config` 里的 `upstream` 与仓库级代理：

- `scripts/release-flow/*.mjs`
- `.github/workflows/release-flow.yml`
- `.github/workflows/sync-upstream.yml`（可选镜像，见下）

禁止修改官方源码与打包定义：`src/`、`config/`、`package.json`、已有 workflow、锁文件。禁止 `git push upstream`，禁止把 `origin` 推到 `https://github.com/stablyai/orca.git` 或 `git@github.com:stablyai/orca.git`。禁止 `--no-verify`、裸 `tsc`、裸 `vitest`。代理与 remote 的修改不进提交。

`package.json` 里下面「已核对事实」的脚本名、`engines.node` 或 `packageManager` 对不上时，停止并先改正本技能的事实段，不要另造打包命令。

## 已核对事实

来源：`package.json`、`.github/workflows/dev-channel-win-build.yml`、`.github/workflows/adhoc-mac-build.yml`、`.github/workflows/hourly-mac-build.yml`、`.github/workflows/release-mac-build.yml`、`config/electron-builder.config.cjs`、`config/scripts/desktop-distribution/macos/build-mac-local.mjs`、`config/scripts/desktop-distribution/macos/adhoc-mac-manifests.mjs`、`config/scripts/desktop-distribution/windows/windows-pe-short-version.cjs`、`src/main/startup/windows-startup/windows-app-data-path.ts`。

- Node：`engines.node` 为 `24`。Actions 用 `actions/setup-node@v6`，`node-version-file: package.json`。
- pnpm：`packageManager` 为 `pnpm@12.18.0`。Actions 用 `pnpm/setup@v2`（`install: false`）。Windows 安装是 `pnpm install --frozen-lockfile`。macOS 安装是 `pnpm install --frozen-lockfile --cpu=current,<arch>`。
- 云端 Windows 无签名打包（与 dev channel 的 stage 步骤同形，不要用 `pnpm run build:win`，那条会先跑完整 `typecheck`）：
  1. `pnpm run build:release`
  2. `pnpm run ensure:electron-runtime`
  3. `pnpm exec electron-builder --config config/electron-builder.config.cjs --win --publish never`
- 云端 macOS 无签名打包。官方签名工作流把 arm64 放在 `macos-15`、x64 放在 `macos-15-intel`，打包行是 `electron-builder --mac dmg zip --<arch> --publish never`，并用 `ORCA_MAC_ADHOC=1`、`ORCA_MAC_HOURLY=1` 或 `ORCA_MAC_RELEASE=1` 打开 `hardenedRuntime`、`notarize` 与 `forceCodeSigning`。无签名不要跑 `pnpm run build:mac`（先 typecheck，并写入 `ORCA_LOCAL_BUILD_VERSION`）或 `build:mac:release`。每个架构三步：
  1. `pnpm run build:release`
  2. `node config/scripts/orcad-distribution/prebuilds/pinned-node-downloads.mjs darwin-<arch>`，然后 `pnpm run ensure:electron-runtime`
  3. `pnpm exec electron-builder --config config/electron-builder.config.cjs --mac dmg zip --<arch> --publish never`
- 本机别名：Windows `pnpm run build:win`；macOS 本机 ad-hoc `pnpm run build:mac`；Linux `pnpm run build:linux`。云端 release-flow 只跑上面的 Windows 三步和 macOS 三步。
- 无签名环境变量：Windows 为 `ORCA_WINDOWS_SIGNING_PROVIDER=unsigned`（未设置时同样是 `unsigned`；`signpath` 与 `azure` 不是）和 `CSC_IDENTITY_AUTO_DISCOVERY=false`。macOS 为 `CSC_IDENTITY_AUTO_DISCOVERY=false` 与 `CSC_NAME=-`（ad-hoc；helper 签名先读 `CSC_NAME`）。公证没有单独的关闭变量：`notarize`、`hardenedRuntime`、`forceCodeSigning` 仅当 `ORCA_MAC_RELEASE`、`ORCA_MAC_HOURLY` 或 `ORCA_MAC_ADHOC` 为 `1` 时打开。不要设置 `CSC_LINK`、`WIN_CSC_LINK`、`CSC_KEY_PASSWORD`、`WIN_CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`、`ORCA_WIN_UNINSTALLER_EXPORT_PATH`、`ORCA_WIN_UNINSTALLER_SIGNED_PATH`、`ORCA_MAC_RELEASE`、`ORCA_MAC_HOURLY`、`ORCA_MAC_ADHOC`、`ORCA_WIN_HOURLY`、`ORCA_WIN_ADHOC`。
- 产物：Windows 为 `dist/orca-windows-setup.exe`、`dist/orca-windows-setup.exe.blockmap`、`dist/latest.yml`。macOS dmg 为 `dist/orca-macos-<arch>.dmg`。macOS zip 为 `dist/Orca-<version>-mac.zip`（x64）和 `dist/Orca-<version>-arm64-mac.zip`（arm64）。
- 预览隔离：单实例锁按 userData 区分。Windows 在已有 `--user-data-dir` 时不会改写 userData。开发态还要 `ORCA_DEV_USER_DATA_PATH`。`ORCA_BACKGROUND_LAUNCH=1`。不要用 `ORCA_BYPASS_SINGLE_INSTANCE_LOCK`。

## 检测

在仓库根按顺序做。除依赖兜底安装外，只做静态检查，不运行这四个业务脚本。

0. **冷启动依赖（幂等自检）。** 无论 `scripts/release-flow` 与 `release-flow.yml` 是否已存在，均检测仓库根 `node_modules/.modules.yaml` 是否存在：若缺失则自动执行 `pnpm install --frozen-lockfile`（严禁暂存或提交 `node_modules`）；已存在则跳过，不产生仓库文件变更。
1. **远端。** `git remote get-url upstream` 失败则 `git remote add upstream https://github.com/stablyai/orca.git`。URL 不一致则停止并报告实际值，不要 `set-url`。
2. **代理。** `GIT_TERMINAL_PROMPT=0 git ls-remote --heads https://github.com/stablyai/orca.git HEAD`。失败时只读取仓库级 `git config --local --get http.proxy` 与 `https.proxy`；有值才 `--unset` 对应键，然后重试一次。仍失败则停止。不要动 `--global` 或 `--system`。
3. **四个脚本。** 每个文件存在，首行为对应标记，且含下列记号：
   - `scripts/release-flow/fetch-and-merge.mjs`：`// orca-flow-sync-ops:fetch-and-merge`，`upstream/main`，`--no-ff`，`--no-commit`
   - `scripts/release-flow/run-gates.mjs`：`// orca-flow-sync-ops:run-gates`，`node_modules/.modules.yaml`，`pnpm install --frozen-lockfile`，`pnpm tc:node`，`pnpm tc:web`，`--maxWorkers=2`，`--deny-warnings`
   - `scripts/release-flow/launch-preview.mjs`：`// orca-flow-sync-ops:launch-preview`，`ORCA_BACKGROUND_LAUNCH`，`--user-data-dir`，`ORCA_DEV_USER_DATA_PATH`
   - `scripts/release-flow/publish-tag.mjs`：`// orca-flow-sync-ops:publish-tag`，`orchestrator/main`，`flow-`，以及拒绝 `stablyai/orca` 作为 push URL 的判断
4. **`release-flow.yml`。** 含 `flow-*`、`build-windows`、`build-macos`、`publish-release`、`needs:`、`contents: write`、`macos-15`、`macos-15-intel`、`build:release`、`ensure:electron-runtime`、`pinned-node-downloads.mjs`、`electron-builder`、`--win`、`--mac`、`dmg`、`zip`、`--publish never`、`ORCA_WINDOWS_SIGNING_PROVIDER`、`unsigned`、`CSC_IDENTITY_AUTO_DISCOVERY`、`CSC_NAME`、`orca-windows-setup.exe`、`orca-macos-`、`xattr -cr`。
5. **`sync-upstream.yml`。** 环境变量 `ORCA_FLOW_SKIP_MAIN_MIRROR=1` 时跳过本项，缺文件不算失败。否则文件须含 `upstream/main`、`--ff-only`、`git push origin main`，且不含 `orchestrator/main`。

0–2 的冷启动依赖安装与 git 配置修复不算「部署了仓库文件」。3–5 全部通过时，只输出 `基建已就绪，跳过部署`，然后放行阶段 2。任一必需项缺失或记号不全时，只重写不合格文件，再进入交接。不要改已经通过的文件。

## 脚本契约

四个脚本都是仓库根下的跨平台 `.mjs`：`node:` 内置模块，`spawnSync(git/pnpm, argv, { shell: false })`，stdio 的 JSON 一行写到 stdout，日志写 stderr。跳过也是退出码 0，失败才是非 0。不要 `shell: true`。

**强约束可重入幂等（匹配失败原地停滞 + 单节点重跑）：** 每个脚本都必须假设上一次执行可能在中途失败并被人工原地重跑，不得因前次已完成的半步状态（如合并已完成、`gates.json`/`preview.json` 已写入、合并提交已落盘、同日 tag 已指向当前 `HEAD`）而报错卡死；但若出现真实冲突、门禁失败、二进制缺失或同名 tag 指向其他提交，必须明确失败退出。

### fetch-and-merge.mjs

- 首先 `git fetch upstream main`。
- 幂等重入检查：
  - 若 `git rev-parse -q --verify MERGE_HEAD` 存在：检查 `git diff --name-only --diff-filter=U` 是否有未解决冲突——仍有冲突则退出 3；已无冲突且仅处于待提交合并态时，直接收集提交并打印 `{"status":"merged","head":"<sha>","upstream":"<sha>","commits":[...],"resumed":true}` 退出 0；
  - 若 `upstream/main` 已是 `HEAD` 的祖先且工作区干净：打印 `{"status":"skip","reason":"up-to-date","head":"<sha>","upstream":"<sha>"}` 并退出 0；
  - 否则若工作区非空（存在非合并态未清理脏改动）则退出 2。
- 正常合入：用 `git log --reverse --format=%H%x09%s HEAD..upstream/main` 收集提交，执行 `git merge --no-ff --no-commit upstream/main`。成功打印 `{"status":"merged","head":"<sha>","upstream":"<sha>","commits":[{"sha":"...","subject":"..."}]}`；冲突退出 3，不提交。

### run-gates.mjs

1. **开头冷启动依赖兜底**：检测仓库根 `node_modules/.modules.yaml` 是否存在，缺失则先执行 `pnpm install --frozen-lockfile`（严禁修改或提交 `node_modules` 与锁文件），安装失败直接退出 1。
2. 顺序执行门禁（可重复重跑，前一步失败即停，不要并行开多组检查）：
   1. `pnpm tc:node`
   2. `pnpm tc:web`
   3. `pnpm test src/main/runtime/workflow -- --maxWorkers=2`
   4. 对本次合并/未提交改动的 `ts/tsx/js/jsx/mjs/cjs` 跑 `pnpm exec oxlint --threads=2 --deny-warnings`。命令行过长时按所在目录分批，仍然 `--threads=2`。失败若落在本流程新建路径以外，不要改官方文件，直接退出 1。

通过时覆盖写入 `~/.cache/orca-flow-sync/gates.json` 与 stdout：`{"status":"pass","upstream":"<upstream/main sha>"}`。

### launch-preview.mjs

用户数据目录用 `path.join(homedir(), '.cache', 'orca-flow-preview')`，不要用正在运行的编排台 profile，也不要碰 `%APPDATA%/orca` 或 `orca-dev`。环境变量设置 `ORCA_BACKGROUND_LAUNCH=1` 与 `ORCA_DEV_USER_DATA_PATH=<该目录>`，参数带 `--user-data-dir <该目录>`。`windowsHide: true`，`detached`，`stdio: 'ignore'`，`unref`。二进制优先 `dist/win-unpacked/Orca.exe`；否则在 `out/main/index.js` 存在时启动 `node_modules/electron` 的平台可执行文件，cwd 为仓库根。都没有则打印 `{"status":"no-binary"}` 并退出 1。不要启动 `pnpm dev`，不要激活窗口。可重入重跑：清理/覆盖旧的 `~/.cache/orca-flow-sync/preview.json`，若旧预览进程已退出或重启拉起均正常返回 `{"status":"launched","pid":N,"userData":"...","binary":"..."}`。

### publish-tag.mjs

读取 `~/.cache/orca-flow-sync/gates.json` 与 `~/.cache/orca-flow-sync/preview.json`。任一缺失、`status` 不是通过/已启动，或 `upstream` 不等于当前 `upstream/main`，退出 2。校验 `git remote get-url origin` 不得指向 `stablyai/orca`。

可重入幂等提交、推送与打标：

1. 检查合并状态与工作区：
   - 若存在 `MERGE_HEAD`（有未解决冲突先退出 3）：执行 `git commit` 生成合并提交，说明为：

```text
merge(orchestrator): sync upstream/main <shortsha>

<commits，每行一条 subject>
```

- 若无 `MERGE_HEAD` 但 `upstream/main` 已是 `HEAD` 的祖先且工作区干净（说明上次重跑前合并提交已成功落盘）：自动跳过 `git commit`，继续执行第 2 步；
- 若既无 `MERGE_HEAD` 又未合并 `upstream/main`，或工作区仍有非预期脏文件，退出 2。

2. 执行 `git push origin orchestrator/main`。
3. 检查本地 tag `flow-YYYYMMDD`（UTC 日期）：
   - 若 tag 不存在：创建附注 tag（说明与合并提交说明相同）并执行 `git push origin refs/tags/flow-YYYYMMDD`；
   - 若 tag 已存在且 `git rev-parse refs/tags/flow-YYYYMMDD^{commit}` 等于 `HEAD`：跳过创建，直接幂等执行 `git push origin refs/tags/flow-YYYYMMDD`（若远端分支与远端 tag 均已指向 `HEAD`，可返回 `{"status":"skip","reason":"tag-exists","tag":"flow-YYYYMMDD"}` 退出 0）；
   - 若 tag 已存在但指向其他提交：退出 4，严禁强删或移动已有 tag。

成功打印 `{"status":"pushed","branch":"orchestrator/main","tag":"flow-YYYYMMDD","remote":"origin"}`。

## release-flow.yml

监听 `flow-*`。`concurrency.group` 为 `release-flow-${{ github.ref }}`，不要取消正在进行的打包。三个 job 并行打包，再汇总到同一个 Release。checkout / pnpm / node 的 Action 版本、构建命令、runner、安装参数和无签名变量都用「已核对事实」，`ref: ${{ github.ref }}`。保持这三个 job，不要打开官方签名开关。

- `build-windows`：`runs-on: windows-latest`。Windows 安装命令和三步打包。打包步用 pwsh。`actions/upload-artifact@v7` 的名字为 `release-windows`，路径是事实中的三个 Windows 产物。本 job 不创建 Release。
- `build-macos`：矩阵两行，`fail-fast: false`。`arm64` 的 runner 是 `macos-15`，`x64` 的 runner 是 `macos-15-intel`。用事实中的 macOS 安装命令和三步，`<arch>` 换成 `${{ matrix.arch }}`。环境只放 macOS 无签名变量。`actions/upload-artifact@v7` 的名字为 `release-macos-${{ matrix.arch }}`，路径是该架构的 `dist/orca-macos-${{ matrix.arch }}.dmg` 和 `dist/Orca-*-mac.zip`。本 job 不创建 Release。
- `publish-release`：`needs: [build-windows, build-macos]`，`runs-on: ubuntu-24.04`，`permissions: contents: write`。`actions/download-artifact@v8` 下载到 `artifacts/`。`GH_TOKEN: ${{ github.token }}`。说明先取 `git tag -l --format=%(contents) "$GITHUB_REF_NAME"`，为空则用 `git show -s --format=%B HEAD`（上游提交摘要），然后固定追加一行 `macOS 首次打开前在终端执行：xattr -cr /Applications/Orca.app`。`gh release create` 一次上传 Windows 与 macOS 产物。不要发布到 `stablyai/orca` 或 `orca-hourly` / `orca-adhoc`。

## sync-upstream.yml

可选。只快进 Fork 的 `main`，不碰 `orchestrator/main`。`workflow_dispatch` 加 cron `17 16 * * *`（UTC，约 Asia/Shanghai 00:17）。`contents: write`，`ubuntu-latest`，`actions/checkout@v6` 的 `ref: main`。`git remote add upstream https://github.com/stablyai/orca.git`，已存在则 `set-url` 到同一地址。`git fetch upstream main`，`git merge --ff-only upstream/main`，`git push origin main`。分叉则失败停下，不要合并提交，不要 push upstream。

## 交接

本节点若写入或修复了任一仓库内基建文件：在仓库根执行 `oxlint --threads=2 --deny-warnings scripts/release-flow`、`oxlint --threads=2 --config config/oxlint-js-plugins.json --deny-warnings scripts/release-flow`、`ast-grep scan --config config/sgconfig.yml --min-severity warning scripts/release-flow`，以及 `oxfmt --threads=2 --write` 覆盖这些 `.mjs` 和新建的 workflow。只暂存这些基建文件，提交说明必须是 `chore(infra): bootstrap release-flow infrastructure`。不要 push。提交后 `git status --porcelain` 必须为空，再输出 `基建已提交，工作区干净，放行阶段 2`。钩子留下脏文件则停止并报告，不要 amend。同一提交失败两次即停。

检测已通过时不要提交，只输出 `基建已就绪，跳过部署`。
