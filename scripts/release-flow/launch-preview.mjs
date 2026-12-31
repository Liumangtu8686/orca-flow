// orca-flow-sync-ops:launch-preview
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..', '..')
process.chdir(root)

function resolveStateDir() {
  const result = spawnSync('git', ['rev-parse', '--git-path', 'orca-flow-sync'], {
    cwd: root,
    shell: false,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024
  })
  if (!result.error && result.status === 0 && result.stdout.trim()) {
    return result.stdout.trim()
  }
  return path.join('.git', 'orca-flow-sync')
}

const stateDirRel = resolveStateDir()
const cacheDir = path.resolve(root, stateDirRel)
const userDataRel = path.join(stateDirRel, 'preview-profile')
const userData = path.resolve(root, userDataRel)
const MAX_BUFFER = 64 * 1024 * 1024

function noBinary() {
  process.stdout.write(`${JSON.stringify({ status: 'no-binary' })}\n`)
  process.exit(1)
}

function electronBinary() {
  const base = path.join(root, 'node_modules', 'electron', 'dist')
  if (process.platform === 'win32') {
    return path.join(base, 'electron.exe')
  }
  if (process.platform === 'darwin') {
    return path.join(base, 'Electron.app', 'Contents', 'MacOS', 'Electron')
  }
  return path.join(base, 'electron')
}

function packagedBinary() {
  const candidates =
    process.platform === 'win32'
      ? [path.join(root, 'dist', 'win-unpacked', 'Orca.exe')]
      : process.platform === 'darwin'
        ? [
            path.join(root, 'dist', 'mac-arm64', 'Orca.app', 'Contents', 'MacOS', 'Orca'),
            path.join(root, 'dist', 'mac', 'Orca.app', 'Contents', 'MacOS', 'Orca'),
            path.join(root, 'dist', 'mac-x64', 'Orca.app', 'Contents', 'MacOS', 'Orca')
          ]
        : [
            path.join(root, 'dist', 'linux-unpacked', 'orca'),
            path.join(root, 'dist', 'linux-unpacked', 'Orca')
          ]
  return candidates.find((candidate) => existsSync(candidate)) || ''
}

function runPnpm(args) {
  const options = {
    cwd: root,
    shell: false,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER
  }
  const result = spawnSync('pnpm', args, options)
  if (result.error?.code === 'ENOENT') {
    return spawnSync('pnpm.cmd', args, options)
  }
  return result
}

function ensureBuild() {
  const devMain = path.join(root, 'out', 'main', 'index.js')
  process.stderr.write('[launch-preview] running pnpm run build:electron-vite\n')
  const build = runPnpm(['run', 'build:electron-vite'])
  if (build.stdout) {
    process.stderr.write(build.stdout)
  }
  if (build.stderr) {
    process.stderr.write(build.stderr)
  }
  if (build.error || build.status !== 0) {
    process.stderr.write(
      `[launch-preview] build:electron-vite failed: ${build.error?.message || build.status}\n`
    )
    return false
  }
  process.stderr.write('[launch-preview] running pnpm run ensure:electron-runtime\n')
  const runtime = runPnpm(['run', 'ensure:electron-runtime'])
  if (runtime.stdout) {
    process.stderr.write(runtime.stdout)
  }
  if (runtime.stderr) {
    process.stderr.write(runtime.stderr)
  }
  if (runtime.error || runtime.status !== 0) {
    process.stderr.write(
      `[launch-preview] ensure:electron-runtime failed: ${runtime.error?.message || runtime.status}\n`
    )
    return false
  }
  return existsSync(devMain)
}

mkdirSync(userData, { recursive: true })
mkdirSync(cacheDir, { recursive: true })

const previewJson = path.join(cacheDir, 'preview.json')

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function runningPreview() {
  try {
    const previous = JSON.parse(readFileSync(previewJson, 'utf8'))
    if (previous?.pid && processAlive(previous.pid)) {
      return previous
    }
  } catch {
    return null
  }
  return null
}

function quoteToken(value) {
  return `"${value}"`
}

function powershellPath() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const full = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(full) ? full : 'powershell.exe'
}

function launchOutsideJob(binary, args) {
  const cmdPath = path.join(cacheDir, 'preview-launch.cmd')
  const scriptPath = path.join(cacheDir, 'preview-launch.ps1')
  const commandLine = [binary, ...args].map(quoteToken).join(' ')
  const cmdLines = [
    '@echo off',
    'set "ORCA_BACKGROUND_LAUNCH="',
    'set "ELECTRON_FORCE_IS_PACKAGED="',
    'set "ELECTRON_RUN_AS_NODE="',
    `set "ORCA_DEV_USER_DATA_PATH=${userData}"`,
    `cd /d ${quoteToken(root)}`,
    commandLine
  ]
  writeFileSync(cmdPath, `${cmdLines.join('\r\n')}\r\n`)
  const psLines = [
    "$ErrorActionPreference = 'Stop'",
    '$startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
    '$command = \'cmd.exe /c ""\' + $env:ORCA_PREVIEW_CMD + \'""\'',
    '$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command; CurrentDirectory = $env:ORCA_PREVIEW_ROOT; ProcessStartupInformation = $startup }',
    "if ($result.ReturnValue -ne 0) { [Console]::Error.WriteLine('Win32_Process.Create failed: ' + $result.ReturnValue); exit 1 }",
    '[Console]::Out.WriteLine($result.ProcessId)'
  ]
  writeFileSync(scriptPath, `${psLines.join('\r\n')}\r\n`)
  const result = spawnSync(
    powershellPath(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    {
      cwd: root,
      shell: false,
      encoding: 'utf8',
      env: { ...process.env, ORCA_PREVIEW_CMD: cmdPath, ORCA_PREVIEW_ROOT: root },
      maxBuffer: MAX_BUFFER
    }
  )
  if (result.stderr) {
    process.stderr.write(result.stderr)
  }
  if (result.error) {
    process.stderr.write(`${result.error.message}\n`)
    return 0
  }
  const pid = Number((result.stdout || '').trim().split(/\r?\n/).pop())
  return result.status === 0 && Number.isInteger(pid) && pid > 0 ? pid : 0
}

const existing = runningPreview()
if (existing) {
  const payload = { ...existing, status: 'launched' }
  writeFileSync(previewJson, `${JSON.stringify(payload)}\n`)
  process.stdout.write(`${JSON.stringify(payload)}\n`)
  process.exit(0)
}

const unpacked = packagedBinary()

let binary = ''
let args = ['--user-data-dir', userData]

if (unpacked) {
  binary = unpacked
} else {
  if (!ensureBuild()) {
    noBinary()
  }
  binary = electronBinary()
  if (!existsSync(binary)) {
    noBinary()
  }
  args = ['.', '--user-data-dir', userData]
}

let pid = 0

if (process.platform === 'win32') {
  process.stderr.write('[launch-preview] starting preview outside workflow job via WMI\n')
  pid = launchOutsideJob(binary, args)
  if (!pid) {
    noBinary()
  }
  await new Promise((resolve) => setTimeout(resolve, 1500))
  if (!processAlive(pid)) {
    process.stderr.write(`[launch-preview] preview exited early (pid ${pid})\n`)
    process.exit(1)
  }
} else {
  const childEnv = { ...process.env }
  delete childEnv.ORCA_BACKGROUND_LAUNCH
  delete childEnv.ELECTRON_FORCE_IS_PACKAGED
  delete childEnv.ELECTRON_RUN_AS_NODE
  childEnv.ORCA_DEV_USER_DATA_PATH = userData

  const child = spawn(binary, args, {
    cwd: root,
    shell: false,
    windowsHide: true,
    detached: true,
    stdio: 'ignore',
    env: childEnv
  })

  if (!child.pid) {
    noBinary()
  }

  await new Promise((resolve) => setTimeout(resolve, 1500))
  if (child.exitCode !== null && child.exitCode !== 0) {
    process.stderr.write(`[launch-preview] preview exited early with code ${child.exitCode}\n`)
    process.exit(1)
  }
  child.unref()
  pid = child.pid
}

const payload = {
  status: 'launched',
  pid,
  userData: userDataRel,
  binary: path.relative(root, binary)
}
writeFileSync(previewJson, `${JSON.stringify(payload)}\n`)
process.stdout.write(`${JSON.stringify(payload)}\n`)
