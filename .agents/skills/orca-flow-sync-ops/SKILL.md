---
name: orca-flow-sync-ops
description: 上游同步发布工作流的第 1 节点。幂等检测 upstream、scripts/release-flow 与 release-flow.yml，缺则自举并单独提交，齐则输出「基建已就绪，跳过部署」。
---

# orca-flow-sync-ops

编排台第 1 节点：基础设施检测与自举。后续节点才运行拉取、门禁、预览和打标签。本节点不执行那四步。

技能必须留在 `.agents/skills/orca-flow-sync-ops/SKILL.md`。`WorkflowSkillsBridge.listSkills` 通过 `buildSkillDiscoverySources` 扫描仓库根 `.agents/skills`（`sourceKind: repo`），选择器显示 frontmatter `name`。`.orca/skills` 不在扫描根中。该目录被 `/.agents/skills/` 忽略；本文件已强制跟踪，不要移动、取消跟踪或改 `name`。

## 边界

只允许新增或修复下列路径，外加本机 `.git/config` 里的 `upstream`、仓库级代理与本地非交互凭证配置（`credential.helper` / `credential.username`，不进提交）：

- `scripts/release-flow/*.mjs`
- `.github/workflows/release-flow.yml`
- `.github/workflows/sync-upstream.yml`（可选镜像，见下）

禁止修改官方源码与打包定义：`src/`、`config/`、`package.json`、已有 workflow、锁文件。禁止 `git push upstream`，禁止把 `origin` 推到 `https://github.com/stablyai/orca.git` 或 `git@github.com:stablyai/orca.git`。禁止 `--no-verify`、裸 `tsc`、裸 `vitest`；唯一例外是 `publish-tag.mjs` 的自动合并提交在子进程环境设 `HUSKY=0` 跳过仓库 `lint-staged`（合并提交含近两万个上游文件，跑全量钩子会长时间无输出并触发节点 30 分钟超时；门禁已在 `run-gates.mjs` 单独校验 `scripts/release-flow`）。代理与 remote 的修改不进提交。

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
- 预览隔离：单实例锁按 userData 区分。Windows 在已有 `--user-data-dir` 时不会改写 userData。开发态还要 `ORCA_DEV_USER_DATA_PATH`。不要设置 `ORCA_BACKGROUND_LAUNCH`（预览需可见窗口供人工验收）。不要用 `ORCA_BYPASS_SINGLE_INSTANCE_LOCK`。

## 检测

在仓库根按顺序做。除依赖兜底安装外，只做检查，不运行那四个业务脚本。

**前置：环境预检（只读，优先执行）。** 若 `scripts/release-flow/preflight-env.mjs` 存在，在执行下面 0–5 之前先运行 `node scripts/release-flow/preflight-env.mjs`；退出码非 0 时立即停止，把 `[fail]` 项原样告诉用户，不要继续安装依赖、自举脚本或提交。该脚本只读检测：

- Node（按 `package.json` 的 `engines.node`，当前 24）、pnpm（按 `packageManager`，当前 12.18.0）、git 是否可用；
- 工作区是否为 Git 仓库根、可读写，`origin` 是否已配置且不指向 `stablyai/orca`；
- 非交互 `git push --dry-run origin HEAD:refs/heads/orchestrator/main`（子进程环境注入 `GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、清空 `GIT_ASKPASS`/`SSH_ASKPASS`）：验证推送凭证。多账号 GCM 需在本机 `.git/config` 设置 `credential.username=<账号>` 并让 `credential.helper` 使用 `manager`（或用 `GH_TOKEN`/`GITHUB_TOKEN`），否则会失败并提示；该预检不推送、不建标签；
- Windows 下 PowerShell 与 WMI `Win32_Process` 是否可用（预览节点依赖）；
- **按当前蓝图动态检测 AI CLI，禁止写死 `grok` 或任何具体模型**：从环境变量 `ORCA_RUN_BOARD_PATH` 与 `ORCA_WF_RUN_ID` 推导 `workflow.sqlite`，只读读取 `workflow_runs.blueprint_state_json`（缺失时回退 `spec_json`），收集当前蓝图所有 AI 节点配置的 `cliId` 与 `model`，再按 `cliId` 查对应内置 CLI 映射（`agy`→`agy`、`codex`→`codex`、`gemini`→`gemini`、`claude`→`claude`、`kiro`→`kiro-cli`/`kiro`、`opencode`→`opencode`、`grok`→`grok`、`cursor`→`cursor-agent`），逐个检查可执行文件是否在 PATH、`--version` 是否可执行、登录态是否有效（各 CLI 的 `authArgs`，或 `OPENAI_API_KEY`/`GEMINI_API_KEY`/`GOOGLE_API_KEY`/`ANTHROPIC_API_KEY` 等环境变量）。蓝图里 AI 节点改成其他 CLI/模型时自动跟随新配置检测；`custom` CLI 无法从蓝图解析命令，只输出警告需人工确认。缺少工作流环境变量或数据库时只警告，不猜测、不写死默认 CLI。

若 `preflight-env.mjs` 原本不存在、在本轮按第 3 项被补齐，则补齐后再执行一次；通过后才可放行阶段 2。

0. **冷启动依赖（幂等自检）。** 无论 `scripts/release-flow` 与 `release-flow.yml` 是否已存在，均检测仓库根 `node_modules/.modules.yaml` 是否存在：若缺失则自动执行 `pnpm install --frozen-lockfile`（严禁暂存或提交 `node_modules`）；已存在则跳过，不产生仓库文件变更。
1. **远端。** `git remote get-url upstream` 失败则 `git remote add upstream https://github.com/stablyai/orca.git`。URL 不一致则停止并报告实际值，不要 `set-url`。
2. **代理。** `GIT_TERMINAL_PROMPT=0 git ls-remote --heads https://github.com/stablyai/orca.git HEAD`。失败时只读取仓库级 `git config --local --get http.proxy` 与 `https.proxy`；有值才 `--unset` 对应键，然后重试一次。仍失败则停止。不要动 `--global` 或 `--system`。
3. **五个脚本。** 每个文件存在，首行为对应标记，且含下列记号：
   - `scripts/release-flow/fetch-and-merge.mjs`：`// orca-flow-sync-ops:fetch-and-merge`，`upstream/main`，`--no-ff`，`--no-commit`
   - `scripts/release-flow/run-gates.mjs`：`// orca-flow-sync-ops:run-gates`，`node_modules/.modules.yaml`，`pnpm install --frozen-lockfile`，`pnpm tc:node`，`pnpm tc:web`，`--maxWorkers=2`，`--deny-warnings`
   - `scripts/release-flow/launch-preview.mjs`：`// orca-flow-sync-ops:launch-preview`，`--user-data-dir`，`ORCA_DEV_USER_DATA_PATH`，`out/main/index.js`，`build:electron-vite`
   - `scripts/release-flow/publish-tag.mjs`：`// orca-flow-sync-ops:publish-tag`，`HEAD:refs/heads/orchestrator/main`，`flow-`，`ls-remote`，以及拒绝 `stablyai/orca` 作为 push URL 的判断
   - `scripts/release-flow/preflight-env.mjs`：`// orca-flow-sync-ops:preflight-env`，`ORCA_RUN_BOARD_PATH`，`ORCA_WF_RUN_ID`，`blueprint_state_json`，`git push --dry-run`，`CLI_SPECS`（映射内置 `cliId` 到命令，不写死单个 AI 模型）
4. **`release-flow.yml`。** 含 `flow-*`、`build-windows`、`build-macos`、`publish-release`、`needs:`、`contents: write`、`macos-15-intel`、`include_macos_arm64`、`install-mobile-dependencies`、`build:release`、`ensure:electron-runtime`、`pinned-node-downloads.mjs`、`electron-builder`、`--win`、`--mac`、`dmg`、`zip`、`--publish never`、`ORCA_WINDOWS_SIGNING_PROVIDER`、`unsigned`、`CSC_IDENTITY_AUTO_DISCOVERY`、`CSC_NAME`、`orca-windows-setup.exe`、`orca-macos-`、`gh release view`、`--clobber`、`Rosetta 2`、`xattr -cr`。
5. **`sync-upstream.yml`。** 环境变量 `ORCA_FLOW_SKIP_MAIN_MIRROR=1` 时跳过本项，缺文件不算失败。否则文件须含 `upstream/main`、`--ff-only`、`git push origin main`，且不含 `orchestrator/main`。

0–2 的冷启动依赖安装与 git 配置修复不算「部署了仓库文件」。环境预检通过且 3–5 全部通过时，只输出 `基建已就绪，跳过部署`，然后放行阶段 2。环境预检失败则直接停止并报告，不允许「已就绪」放行。任一必需脚本或配置缺失、记号不全时，只重写不合格文件，再进入交接。不要改已经通过的文件。

## 脚本契约

五个脚本都是仓库根下的跨平台 `.mjs`：`node:` 内置模块，`spawnSync(git/pnpm, argv, { shell: false })`。四个业务脚本（`fetch-and-merge`、`run-gates`、`launch-preview`、`publish-tag`）把 JSON 一行写到 stdout、日志写 stderr；跳过也是退出码 0，失败才是非 0。`preflight-env.mjs` 是只读预检，每条结果写一行 `[ok]`/`[fail]`/`[warn]`/`[info]` 到 stdout，退出码非 0 表示存在失败项。四个业务脚本不要 `shell: true`；`preflight-env.mjs` 仅在 Windows 执行 `.cmd/.bat` 形式的 AI CLI 时允许 `shell: true`（命令与参数来自脚本内置常量映射，不接受外部输入）。所有 `spawnSync` 显式设置 `maxBuffer`（至少 16–32 MiB）：上游合并的变更文件名清单可达约 1.4 MB，Node 默认 1 MiB 缓冲会触发 `ENOBUFS`。

**路径可迁移（换电脑/换项目目录/任意仓库发版）：** 仓库可以位于任意目录，不绑定 `D:\orca-flow-sync`，不要写死盘符或机器绝对路径，也不要跨仓库共用全局 `~/.cache/orca-flow-sync`。脚本用 `import.meta.dirname` 推导当前仓库根（`<repo>/scripts/release-flow/*.mjs` 上两级）并切到仓库根；状态目录用 `git rev-parse --git-path orca-flow-sync` 解析为当前仓库相对路径（常规克隆为 `.git/orca-flow-sync`，worktree 自动落到各自 git dir，不会污染 `git status`），`gates.json`、`preview.json` 与预览 profile（`.git/orca-flow-sync/preview-profile`）均按仓库隔离且 `preview.json` 记录相对路径。换电脑/换目录/换仓库后：`run-gates.mjs` 会按 `pnpm-lock.yaml` 自动安装依赖，`launch-preview.mjs` 会重新执行 `pnpm run build:electron-vite` 与 `pnpm run ensure:electron-runtime` 以匹配本机 ABI 并生成 `out/`。

**强约束可重入幂等（匹配失败原地停滞 + 单节点重跑）：** 每个脚本都必须假设上一次执行可能在中途失败并被人工原地重跑，不得因前次已完成的半步状态（如合并已完成、`gates.json`/`preview.json` 已写入、合并提交已落盘、同日 tag 已指向当前 `HEAD`）而报错卡死；但若出现真实冲突、门禁失败、二进制缺失或同名 tag 指向其他提交，必须明确失败退出。

### preflight-env.mjs

- 只读环境预检：不改仓库、不写 `.git/config`、不改 `origin`、不真正推送；Git 只执行 `rev-parse`、`remote get-url`、`push --dry-run`。
- 运行时：按 `package.json` 的 `engines.node` 与 `packageManager` 校验 Node（当前 24）与 pnpm（当前 12.18.0），检查 `git --version`；校验工作区是 Git 仓库根、可读写，`origin` 存在且不指向 `stablyai/orca`。
- 推送凭证：在清理后的环境（`GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、`GIT_ASKPASS=''`、`SSH_ASKPASS=''`）执行 `git push --dry-run origin HEAD:refs/heads/orchestrator/main`，超时 45 秒；认证/提示被禁用/超时判失败并提示配置本地 `credential.username`（多账号 GCM）或 `GH_TOKEN`/`GITHUB_TOKEN`，远端非快进只警告（认证已通）。
- Windows：检查系统 PowerShell 存在且 `Get-CimClass Win32_Process` 可用（预览节点依赖 PowerShell/WMI）。
- **AI CLI 动态发现（禁止写死 `grok` 或任何模型）**：从 `ORCA_RUN_BOARD_PATH` 上溯两级得到 `<project>/workflow.sqlite`，用 `ORCA_WF_RUN_ID` 只读查询 `workflow_runs.blueprint_state_json`（缺失回退 `spec_json`），收集所有 AI 节点的 `cliId` 与 `model`；按 `CLI_SPECS` 映射（`agy`/`codex`/`gemini`/`claude`/`kiro`/`opencode`/`grok`/`cursor` 各自命令与版本参数）在 PATH 查找可执行文件，执行 `--version` 与登录/鉴权检查（各 CLI 的 `authArgs`，或对应 `authEnvVars` 已设置），登录探测超时 30 秒。`custom` 只警告需人工确认；未知 `cliId` 失败并提示补充映射。蓝图里更换 AI CLI 或模型时自动按新配置检测，不改脚本。缺少工作流环境变量或数据库时只警告并跳过 AI CLI 检测，不猜测默认 CLI。

### fetch-and-merge.mjs

- 首先 `git fetch upstream main`。
- 幂等重入检查：
  - 若 `git rev-parse -q --verify MERGE_HEAD` 存在：检查 `git diff --name-only --diff-filter=U` 是否有未解决冲突——仍有冲突则保留现场并打印 `{"status":"conflict","head":"<sha>","upstream":"<sha>","commits":[...],"conflicts":[...],"resumed":true}` 退出 0（交给下一个 AI 节点解决）；已无冲突且仅处于待提交合并态时，直接收集提交并打印 `{"status":"merged","head":"<sha>","upstream":"<sha>","commits":[...],"resumed":true}` 退出 0；
  - 若 `upstream/main` 已是 `HEAD` 的祖先且工作区干净：打印 `{"status":"skip","reason":"up-to-date","head":"<sha>","upstream":"<sha>"}` 并退出 0；
  - 否则若工作区非空（存在非合并态未清理脏改动）则退出 2。
- 正常合入：用 `git log --reverse --format=%H%x09%s HEAD..upstream/main` 收集提交，执行 `git merge --no-ff --no-commit upstream/main`。成功打印 `{"status":"merged","head":"<sha>","upstream":"<sha>","commits":[{"sha":"...","subject":"..."}]}`；产生冲突时不提交、保留 `MERGE_HEAD` 与冲突现场，打印 `{"status":"conflict","head":"<sha>","upstream":"<sha>","commits":[...],"conflicts":[...]}` 并退出 0（交给下一个 AI 节点解决）；其余错误退出非 0。

### run-gates.mjs

1. **开头冷启动依赖兜底**：检测仓库根 `node_modules/.modules.yaml` 是否存在；缺失、或 `pnpm-lock.yaml` 的修改时间晚于它（说明上游合并更新了锁文件）时，先执行 `pnpm install --frozen-lockfile`（严禁修改或提交 `node_modules` 与锁文件），安装失败直接退出 1。
2. 顺序执行门禁（可重复重跑，前一步失败即停，不要并行开多组检查）：
   1. `pnpm tc:node`
   2. `pnpm tc:web`
   3. `pnpm test src/main/runtime/workflow -- --maxWorkers=2`
   4. 只对 `scripts/release-flow` 下相对 `upstream/main` 的改动与未跟踪文件（`git diff --name-only upstream/main -- scripts/release-flow` + `git ls-files --others --exclude-standard -- scripts/release-flow`）里的 `ts/tsx/js/jsx/mjs/cjs` 跑 `pnpm exec oxlint --threads=2 --deny-warnings`；不要把上游合并带进来的整批变更或既有业务源码全量 lint。命令行过长时按所在目录分批，仍然 `--threads=2`。失败若落在本流程新建路径以外，不要改官方文件，直接退出 1。

通过时覆盖写入当前仓库相对状态目录（`git rev-parse --git-path orca-flow-sync`，即 `.git/orca-flow-sync/gates.json`）与 stdout：`{"status":"pass","upstream":"<upstream/main sha 或空>","head":"<HEAD sha>"}`。

### launch-preview.mjs

用户数据目录放在当前仓库相对状态目录下的 `preview-profile`（即 `.git/orca-flow-sync/preview-profile`，按仓库隔离且不污染 `git status`），不要用正在运行的编排台 profile，也不要碰 `%APPDATA%/orca` 或 `orca-dev`。环境变量设置 `ORCA_DEV_USER_DATA_PATH=<该目录>`，参数带 `--user-data-dir <该目录>`；**不要设置 `ORCA_BACKGROUND_LAUNCH`**（若父进程环境继承了它，必须从子进程 env 中删除），并删除 `ELECTRON_FORCE_IS_PACKAGED`、`ELECTRON_RUN_AS_NODE`，确保预览窗口可见/前台显示供人工验收。工作流 shell 节点在 Windows 的 kill-on-close Job Object 中运行，普通子进程即使 `detached: true` 也会在节点结束时被一起结束；Windows 上必须经 WMI `Win32_Process.Create` 启动一个 cmd 包装脚本（清空后台变量、设置 `ORCA_DEV_USER_DATA_PATH`、`cd /d` 到仓库根后直接运行预览二进制）使预览进程脱离 Job 并在节点结束后存活；macOS/Linux 用 `detached: true`、`stdio: 'ignore'`、`unref` 启动新会话。二进制优先 `dist/win-unpacked/Orca.exe`（存在则跳过构建直接启动）；否则先在仓库根执行 `pnpm run build:electron-vite` 与 `pnpm run ensure:electron-runtime` 保证预览反映本次合并结果与 Electron ABI 原生模块（构建日志写 stderr，不要污染 stdout JSON；electron-vite 自身有构建缓存，输入未变时很快），再用 `node_modules/electron` 的平台可执行文件启动仓库根，cwd 为仓库根。启动后等待约 1.5 秒确认子进程未立即退出再写 `preview.json`；构建失败或二进制缺失则打印 `{"status":"no-binary"}` 并退出 1。不要启动 `pnpm dev`。可重入重跑：清理/覆盖当前仓库 `.git/orca-flow-sync/preview.json`（`userData` 与 `binary` 均写相对路径），若旧预览进程已退出或重启拉起均正常返回 `{"status":"launched","pid":N,"userData":"...","binary":"..."}`。

### publish-tag.mjs

读取当前仓库相对状态目录（`git rev-parse --git-path orca-flow-sync`，即 `.git/orca-flow-sync`）下的 `gates.json` 与 `preview.json`。任一缺失、`status` 不是通过/已启动，或（有 `upstream/main` 时 `gates.upstream !== upstream/main`；无 `upstream/main` 时 `gates.head !== HEAD`），退出 2。校验 `git remote get-url origin` 不得指向 `stablyai/orca`。

所有 git 子进程设置 `GIT_TERMINAL_PROMPT=0` 与 10 分钟超时，避免等待凭证或网络时无输出挂死。合并提交 `git commit` 必须带 `HUSKY=0`：上游合并暂存近两万个文件，仓库 `pre-commit` 的 `lint-staged --quiet` 会长时间无输出并耗尽节点 30 分钟超时（此前已实际发生）。每一步（校验、提交、推送分支、创建 tag、推送 tag）先向 stderr 写 `[publish-tag] ...` 进度，失败时把 git stdout/stderr 一并写出，便于节点日志定位。

可重入幂等提交、推送与打标：

1. 检查合并状态与工作区：
   - 若存在 `MERGE_HEAD`（有未解决冲突先退出 3）：执行 `HUSKY=0 git commit` 生成合并提交（跳过 `lint-staged`），说明为：

```text
merge(orchestrator): sync upstream/main <shortsha>

<commits，每行一条 subject>
```

- 若无 `MERGE_HEAD` 但 `upstream/main` 已是 `HEAD` 的祖先且工作区干净（说明上次重跑前合并提交已成功落盘）：自动跳过 `git commit`，继续执行第 2 步；
- 若既无 `MERGE_HEAD` 又未合并 `upstream/main`，或工作区仍有非预期脏文件，退出 2。

2. 执行 `git push origin HEAD:refs/heads/orchestrator/main`（兼容 detached HEAD）。
3. 同时查询本地与远端同日 tag（`git for-each-ref` 与 `git ls-remote --tags origin "refs/tags/flow-YYYYMMDD*"`，UTC 日期）：
   - 若已有同日 tag 指向当前 `HEAD`（含远端分支与远端 tag 均已指向 `HEAD` 时直接返回 `{"status":"skip","reason":"tag-exists","tag":"<tag>"}` 退出 0）：幂等复用该 tag，补推缺失的远端分支或 tag；
   - 若 `flow-YYYYMMDD` 已被其他提交占用（本地或远端任一侧存在）：自动递增尝试 `flow-YYYYMMDD.1`、`flow-YYYYMMDD.2`……取首个未占用的标签名，不再因同日多次发版冲突 `exit 4`，严禁强删或移动已有 tag；
   - 创建附注 tag（说明与合并提交说明相同）并执行 `git push origin refs/tags/<tag>`。

成功打印 `{"status":"pushed","branch":"orchestrator/main","tag":"<tag>","remote":"origin"}`。

## release-flow.yml

监听 `flow-*`，并提供 `workflow_dispatch`（可选 `tag` 与默认 `false` 的 `include_macos_arm64` 开关）。`concurrency.group` 为 `release-flow-${{ inputs.tag || github.ref }}`，不要取消正在进行的打包。并行打包后再汇总到同一个 Release。checkout / pnpm / node 的 Action 版本、构建命令、runner、安装参数和无签名变量都用「已核对事实」，保持无签名，不要打开官方签名开关。

- `build-windows`：`runs-on: windows-latest`。Windows 安装命令和三步打包。**必须在 Package 之前执行 `uses: ./.github/actions/install-mobile-dependencies`**：根 `pnpm install --frozen-lockfile` 按根 `pnpm-workspace.yaml` 排除了独立的 `mobile/` 工作区与锁文件，而 `pnpm run build:release` 末尾的 `build:mobile-web` 需要 `mobile/node_modules`，缺失会以 `[build-mobile-web-app-bundle] mobile/ dependencies are not installed` 失败。打包步用 pwsh。`actions/upload-artifact@v7` 的名字为 `release-windows`，路径是事实中的三个 Windows 产物。本 job 不创建 Release。
- `build-macos`：默认仅构建 `x64`（`macos-15-intel`），通过 `workflow_dispatch` 的 `include_macos_arm64`（默认 `false`）保留 `arm64`（`macos-15`）按需开启能力，`fail-fast: false`。用事实中的 macOS 安装命令和三步，`<arch>` 换成 `${{ matrix.arch }}`。**同样必须在 Package 之前执行 `uses: ./.github/actions/install-mobile-dependencies`**（原因同 `build-windows`）。环境只放 macOS 无签名变量。`actions/upload-artifact@v7` 的名字为 `release-macos-${{ matrix.arch }}`，路径是该架构的 `dist/orca-macos-${{ matrix.arch }}.dmg` 和 `dist/Orca-*-mac.zip`。本 job 不创建 Release。
- `publish-release`：`needs: [build-windows, build-macos]`，`runs-on: ubuntu-24.04`，`permissions: contents: write`。`actions/download-artifact@v8` 下载到 `artifacts/`（仅收集本次实际产出的产物，不强依赖 arm64）。`GH_TOKEN: ${{ github.token }}`。说明先取 `git tag -l --format=%(contents) "$TAG"`，为空则用 `git show -s --format=%B HEAD`（上游提交摘要），然后固定追加两行：`Apple Silicon (M 系列) 芯片请下载 x64 版本并通过 Rosetta 2 运行` 与 `macOS 首次打开前在终端执行：xattr -cr /Applications/Orca.app`。发布步骤完全幂等：先 `gh release view "$TAG" >/dev/null 2>&1`，不存在才 `gh release create "$TAG" --title "$TAG" --notes-file release-notes.txt`，随后统一用 `gh release upload "$TAG" "${files[@]}" --clobber` 上传资产。不要发布到 `stablyai/orca` 或 `orca-hourly` / `orca-adhoc`。

## sync-upstream.yml

可选。只快进 Fork 的 `main`，不碰 `orchestrator/main`。`workflow_dispatch` 加 cron `17 16 * * *`（UTC，约 Asia/Shanghai 00:17）。`contents: write`，`ubuntu-latest`，`actions/checkout@v6` 的 `ref: main`。`git remote add upstream https://github.com/stablyai/orca.git`，已存在则 `set-url` 到同一地址。`git fetch upstream main`，`git merge --ff-only upstream/main`，`git push origin main`。分叉则失败停下，不要合并提交，不要 push upstream。

## 交接

本节点若写入或修复了任一仓库内基建文件：在仓库根执行 `oxlint --threads=2 --deny-warnings scripts/release-flow`、`oxlint --threads=2 --config config/oxlint-js-plugins.json --deny-warnings scripts/release-flow`、`ast-grep scan --config config/sgconfig.yml --min-severity warning scripts/release-flow`，以及 `oxfmt --threads=2 --write` 覆盖这些 `.mjs` 和新建的 workflow。只暂存这些基建文件，提交说明必须是 `chore(infra): bootstrap release-flow infrastructure`。不要 push。提交后 `git status --porcelain` 必须为空，再输出 `基建已提交，工作区干净，放行阶段 2`。钩子留下脏文件则停止并报告，不要 amend。同一提交失败两次即停。

检测已通过时不要提交，只输出 `基建已就绪，跳过部署`。
