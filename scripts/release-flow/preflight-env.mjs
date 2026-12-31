// orca-flow-sync-ops:preflight-env
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

process.chdir(path.resolve(import.meta.dirname, '..', '..'))

const root = process.cwd()
const isWindows = process.platform === 'win32'
const MAX_BUFFER = 16 * 1024 * 1024
const failures = []
const warnings = []

const CLI_SPECS = {
  agy: {
    name: 'Antigravity CLI',
    commands: ['agy'],
    versionArgs: ['--version'],
    authArgs: ['models'],
    authEnvVars: []
  },
  codex: {
    name: 'OpenAI Codex CLI',
    commands: ['codex'],
    versionArgs: ['--version'],
    authArgs: ['login', 'status'],
    authEnvVars: ['OPENAI_API_KEY']
  },
  gemini: {
    name: 'Google Gemini CLI',
    commands: ['gemini'],
    versionArgs: ['--version'],
    authEnvVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY']
  },
  claude: {
    name: 'Claude Code CLI',
    commands: ['claude'],
    versionArgs: ['--version'],
    authArgs: ['auth', 'status'],
    authEnvVars: ['ANTHROPIC_API_KEY']
  },
  kiro: {
    name: 'Kiro CLI',
    commands: ['kiro-cli', 'kiro'],
    versionArgs: ['--version'],
    authArgs: ['whoami'],
    authEnvVars: []
  },
  opencode: {
    name: 'OpenCode CLI',
    commands: ['opencode'],
    versionArgs: ['--version'],
    authEnvVars: []
  },
  grok: {
    name: 'Grok Build CLI',
    commands: ['grok'],
    versionArgs: ['--version'],
    authArgs: ['models'],
    authEnvVars: []
  },
  cursor: {
    name: 'Cursor Agent CLI',
    commands: ['cursor-agent'],
    versionArgs: ['--version'],
    authArgs: ['status'],
    authEnvVars: []
  }
}

function write(line) {
  process.stdout.write(`${line}\n`)
}

function pass(message) {
  write(`[ok] ${message}`)
}

function problem(message) {
  failures.push(message)
  write(`[fail] ${message}`)
}

function caution(message) {
  warnings.push(message)
  write(`[warn] ${message}`)
}

function note(message) {
  write(`[info] ${message}`)
}

function summarize(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260)
}

function guardedEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: ''
  }
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd ?? root,
    shell: options.shell ?? false,
    encoding: 'utf8',
    timeout: options.timeout ?? 30000,
    maxBuffer: MAX_BUFFER,
    env: options.env ?? process.env,
    input: options.input
  })
}

function runExecutable(filePath, args, options = {}) {
  if (isWindows && /\.(?:cmd|bat)$/i.test(filePath)) {
    const quote = (part) => `"${String(part).replace(/"/g, '""')}"`
    const line = [filePath, ...args].map(quote).join(' ')
    return spawnSync(line, {
      cwd: options.cwd ?? root,
      shell: true,
      encoding: 'utf8',
      timeout: options.timeout ?? 30000,
      maxBuffer: MAX_BUFFER,
      env: options.env ?? process.env
    })
  }
  return run(filePath, args, options)
}

function findCommand(commands) {
  for (const command of commands) {
    const lookup = run(isWindows ? 'where.exe' : 'which', [command], { timeout: 15000 })
    if (lookup.error || lookup.status !== 0) {
      continue
    }
    const lines = lookup.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const found = isWindows
      ? lines.find((line) => /\.(?:exe|cmd|bat|com)$/i.test(line)) || lines[0]
      : lines[0]
    if (found) {
      return { name: command, path: found }
    }
  }
  return null
}

function checkRuntime() {
  let packageJson = null
  try {
    packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  } catch {
    problem('仓库根缺少可读的 package.json')
  }

  note(`平台 ${process.platform}/${process.arch}，Node ${process.version}`)
  const expectedNode = String(packageJson?.engines?.node ?? '').replace(/[^0-9]/g, '')
  const actualNode = process.versions.node.split('.')[0]
  if (expectedNode && actualNode !== expectedNode) {
    problem(`Node 版本不符合 package.json engines.node=${expectedNode}，当前 ${process.version}`)
  } else {
    pass(`Node ${process.version} 可用${expectedNode ? `（要求 ${expectedNode}）` : ''}`)
  }

  const packageManager = String(packageJson?.packageManager ?? '')
  const expectedPnpm = packageManager.startsWith('pnpm@')
    ? packageManager.slice(5).split('+')[0]
    : ''
  const pnpmFound = findCommand(['pnpm'])
  if (!pnpmFound) {
    problem('pnpm 不可用：PATH 中未找到 pnpm')
  } else {
    const pnpm = runExecutable(pnpmFound.path, ['--version'], { timeout: 20000 })
    if (pnpm.error || pnpm.status !== 0) {
      problem(
        `pnpm 不可用（${pnpmFound.path}）：${summarize(pnpm.stderr || pnpm.error?.message || pnpm.status)}`
      )
    } else {
      const actualPnpm = pnpm.stdout.trim()
      if (expectedPnpm && actualPnpm !== expectedPnpm) {
        problem(
          `pnpm 版本不符：package.json 要求 ${expectedPnpm}，当前 ${actualPnpm}（${pnpmFound.path}）`
        )
      } else {
        pass(
          `pnpm ${actualPnpm} 可用（${pnpmFound.path}${expectedPnpm ? `，要求 ${expectedPnpm}` : ''}）`
        )
      }
    }
  }

  const git = run('git', ['--version'])
  if (git.error || git.status !== 0) {
    problem(`git 不可用：${summarize(git.stderr || git.error?.message || git.status)}`)
  } else {
    pass(git.stdout.trim())
  }
}

function checkWorkspace() {
  const top = run('git', ['rev-parse', '--show-toplevel'])
  if (top.error || top.status !== 0) {
    problem(`当前目录不是 Git 仓库：${summarize(top.stderr || top.error?.message || top.status)}`)
  } else {
    const topPath = path.resolve(top.stdout.trim())
    const same = isWindows ? topPath.toLowerCase() === root.toLowerCase() : topPath === root
    if (same) {
      pass(`工作区是 Git 仓库根：${root}`)
    } else {
      caution(`脚本根 ${root} 与 git 仓库根 ${topPath} 不一致`)
    }
  }

  try {
    accessSync(root, constants.R_OK | constants.W_OK)
    pass('工作区可读写')
  } catch {
    problem(`工作区不可读写：${root}`)
  }

  const origin = run('git', ['remote', 'get-url', 'origin'])
  if (origin.error || origin.status !== 0 || !origin.stdout.trim()) {
    problem(
      `origin remote 未配置：${summarize(origin.stderr || origin.error?.message || origin.status)}`
    )
  } else {
    const url = origin.stdout.trim()
    if (/(?:github\.com[:/])stablyai\/orca(?:\.git)?\/?$/i.test(url)) {
      problem(`origin 指向 stablyai/orca，拒绝继续：${url}`)
    } else {
      pass(`origin 配置存在：${url}`)
    }
  }
}

function checkPushAuth() {
  const result = run('git', ['push', '--dry-run', 'origin', 'HEAD:refs/heads/orchestrator/main'], {
    timeout: 45000,
    env: guardedEnv()
  })
  const text = `${result.stdout || ''}\n${result.stderr || ''}`
  if (result.error?.code === 'ETIMEDOUT') {
    problem('origin push 凭证预检超时：非交互环境可能卡在凭证助手选择或登录提示')
    return
  }
  if (result.error) {
    problem(`origin push 预检无法执行：${result.error.message}`)
    return
  }
  if (result.status === 0) {
    pass('origin push 凭证可用（非交互 git push --dry-run 通过）')
    return
  }
  if (
    /could not read Username|terminal prompts disabled|Cannot prompt|Authentication failed|Permission denied|Invalid username or token|Repository not found|returned error: 40[13]/i.test(
      text
    )
  ) {
    problem(
      `origin push 凭证不可用：请为当前账号配置本地 git credential.username（多账号 GCM），或设置 GH_TOKEN/GITHUB_TOKEN 并完成登录。git: ${summarize(text)}`
    )
    return
  }
  if (/non-fast-forward|\[rejected\]|fetch first|Updates were rejected/i.test(text)) {
    caution(
      'origin push dry-run 被远端以非快进拒绝：认证已通过，但远端 orchestrator/main 与本地分叉'
    )
    return
  }
  problem(`origin push 预检失败：${summarize(text) || '未知错误'}`)
}

function checkWindowsHost() {
  if (!isWindows) {
    return
  }
  const powerShell = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  if (!existsSync(powerShell)) {
    problem(`未找到 Windows PowerShell：${powerShell}（预览启动依赖）`)
    return
  }
  const wmi = run(
    powerShell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$null = Get-CimClass -ClassName Win32_Process -ErrorAction Stop; Write-Output ok'
    ],
    { timeout: 20000 }
  )
  if (wmi.error || wmi.status !== 0 || !String(wmi.stdout).includes('ok')) {
    problem(`PowerShell/WMI 不可用：${summarize(wmi.stderr || wmi.error?.message || wmi.status)}`)
  } else {
    pass('Windows PowerShell/WMI 可用（预览启动依赖）')
  }
}

function extractAiNodes(runRow) {
  const collected = []
  if (runRow.blueprint_state_json) {
    try {
      const state = JSON.parse(runRow.blueprint_state_json)
      for (const stage of state?.blueprint?.stages ?? []) {
        for (const node of stage.nodes ?? []) {
          const cliId = node.cliId || ''
          if (node.nodeKind === 'ai' || (cliId && cliId !== 'shell' && cliId !== 'human_gate')) {
            collected.push({
              nodeId: node.nodeId || '?',
              cliId: cliId || 'custom',
              model: node.model || null,
              customCommandRef: node.customCommandRef || null
            })
          }
        }
      }
    } catch {
      // fall through to spec_json
    }
  }
  if (collected.length === 0 && runRow.spec_json) {
    try {
      const spec = JSON.parse(runRow.spec_json)
      for (const node of spec?.nodes ?? []) {
        const cliId = node.cliId || ''
        if (cliId && cliId !== 'shell' && cliId !== 'human_gate') {
          collected.push({
            nodeId: node.nodeId || node.id || '?',
            cliId,
            model: node.model || null,
            customCommandRef: node.customCommandRef || null
          })
        }
      }
    } catch {
      // handled by empty list below
    }
  }
  return collected
}

async function loadConfiguredAiNodes() {
  const boardPath = process.env.ORCA_RUN_BOARD_PATH
  const runId = process.env.ORCA_WF_RUN_ID
  if (!boardPath || !runId) {
    caution('缺少 ORCA_RUN_BOARD_PATH/ORCA_WF_RUN_ID，无法自动读取当前蓝图的 AI 节点配置')
    return []
  }
  const dbPath = path.resolve(path.dirname(boardPath), '..', '..', 'workflow.sqlite')
  if (!existsSync(dbPath)) {
    caution(`未找到工作流数据库 ${dbPath}，无法自动读取当前蓝图的 AI 节点配置`)
    return []
  }
  let db = null
  try {
    const { DatabaseSync } = await import('node:sqlite')
    db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db
      .prepare('SELECT blueprint_state_json, spec_json FROM workflow_runs WHERE run_id = ?')
      .get(runId)
    if (!row) {
      caution(`工作流数据库里找不到当前运行 ${runId}`)
      return []
    }
    return extractAiNodes(row)
  } catch (error) {
    caution(`读取蓝图 AI 节点配置失败：${error.message}`)
    return []
  } finally {
    db?.close()
  }
}

async function checkAiClis() {
  const nodes = await loadConfiguredAiNodes()
  if (nodes.length === 0) {
    caution('当前蓝图未发现可检测的 AI 节点；未写死任何 CLI，跳过 AI CLI 检测')
    return
  }
  const grouped = new Map()
  for (const node of nodes) {
    const list = grouped.get(node.cliId) ?? []
    list.push(node)
    grouped.set(node.cliId, list)
  }
  for (const [cliId, cliNodes] of grouped) {
    const nodeList = cliNodes
      .map((node) => `${node.nodeId}${node.model ? `(${node.model})` : ''}`)
      .join(', ')
    if (cliId === 'custom') {
      for (const node of cliNodes) {
        caution(
          `AI 节点 ${node.nodeId} 使用 custom CLI（${node.customCommandRef || '未提供 customCommandRef'}），无法从蓝图自动解析命令，请人工确认该自定义 CLI 可用`
        )
      }
      continue
    }
    const spec = CLI_SPECS[cliId]
    if (!spec) {
      problem(
        `AI 节点 ${nodeList} 配置了未识别的 CLI: ${cliId}；请补充 preflight-env.mjs 的检测映射`
      )
      continue
    }
    const found = findCommand(spec.commands)
    if (!found) {
      problem(
        `AI 节点 ${nodeList} 需要 ${spec.name}（命令 ${spec.commands.join(' 或 ')}），当前 PATH 未找到`
      )
      continue
    }
    const version = runExecutable(found.path, spec.versionArgs, {
      timeout: 20000,
      env: guardedEnv()
    })
    const versionText = summarize(`${version.stdout || ''} ${version.stderr || ''}`)
    if (version.error || version.status !== 0) {
      problem(
        `${spec.name} 版本检查失败（${found.name} ${spec.versionArgs.join(' ')}）：${versionText || version.error?.message || version.status}`
      )
      continue
    }
    const authEnv = spec.authEnvVars.find((key) => (process.env[key] || '').trim())
    if (authEnv) {
      pass(
        `${spec.name}（${found.path}）可用：${versionText}；认证环境变量 ${authEnv} 已设置；AI 节点 ${nodeList}`
      )
      continue
    }
    if (spec.authArgs) {
      const auth = runExecutable(found.path, spec.authArgs, {
        timeout: 30000,
        env: guardedEnv()
      })
      const authText = summarize(`${auth.stdout || ''} ${auth.stderr || ''}`)
      if (auth.error || auth.status !== 0) {
        problem(
          `${spec.name}（${found.path}）已安装但登录/鉴权检查失败（${spec.authArgs.join(' ')}）：${authText || auth.error?.message || auth.status}；请先登录该 CLI（AI 节点 ${nodeList}）`
        )
      } else {
        pass(
          `${spec.name}（${found.path}）已就绪：${versionText}；${spec.authArgs.join(' ')} 通过；AI 节点 ${nodeList}`
        )
      }
      continue
    }
    caution(
      `${spec.name}（${found.path}）已安装：${versionText}；该 CLI 无通用登录检测参数，请确认已登录（AI 节点 ${nodeList}）`
    )
  }
}

checkRuntime()
checkWorkspace()
checkPushAuth()
checkWindowsHost()
await checkAiClis()

if (failures.length > 0) {
  write(
    `\n环境预检失败：${failures.length} 项不满足${warnings.length ? `，${warnings.length} 项警告` : ''}`
  )
  process.exit(1)
}
write(`\n环境预检通过${warnings.length ? `（${warnings.length} 项警告）` : ''}`)
