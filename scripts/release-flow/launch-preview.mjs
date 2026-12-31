// orca-flow-sync-ops:launch-preview
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const userData = path.join(homedir(), '.cache', 'orca-flow-preview')
const root = process.cwd()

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

mkdirSync(userData, { recursive: true })

const unpacked = path.join(root, 'dist', 'win-unpacked', 'Orca.exe')
const devMain = path.join(root, 'out', 'main', 'index.js')
let binary = ''
let args = ['--user-data-dir', userData]

if (existsSync(unpacked)) {
  binary = unpacked
} else if (existsSync(devMain)) {
  binary = electronBinary()
  if (!existsSync(binary)) {
    noBinary()
  }
  args = ['.', '--user-data-dir', userData]
} else {
  noBinary()
}

const child = spawn(binary, args, {
  cwd: root,
  shell: false,
  windowsHide: true,
  detached: true,
  stdio: 'ignore',
  env: {
    ...process.env,
    ORCA_BACKGROUND_LAUNCH: '1',
    ORCA_DEV_USER_DATA_PATH: userData
  }
})
child.unref()

if (!child.pid) {
  noBinary()
}

const payload = { status: 'launched', pid: child.pid, userData, binary }
const cacheDir = path.join(homedir(), '.cache', 'orca-flow-sync')
mkdirSync(cacheDir, { recursive: true })
writeFileSync(path.join(cacheDir, 'preview.json'), `${JSON.stringify(payload)}\n`)
process.stdout.write(`${JSON.stringify(payload)}\n`)
